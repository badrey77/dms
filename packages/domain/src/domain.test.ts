import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ALL_RIGHTS,
  PRESETS,
  RIGHT_WIRE_NAMES,
  Rights,
  fromWireNames,
  hasRights,
  normalizeMask,
  presetOf,
  rightBit,
  toWireNames,
} from './rights.js';
import {
  applyDocumentOverlays,
  decide,
  effectiveMask,
  entryMatches,
  folderRights,
  principalSet,
  type AclEntry,
  type DocumentOverlayContext,
} from './acl.js';
import {
  DOCUMENT_STATUSES,
  InvalidTransitionError,
  TRANSITIONS,
  TRASHABLE,
  assertTransition,
  canAddVersion,
  canEditMetadata,
  canTransition,
  findTransition,
  isContentFrozen,
  isInCapture,
  isTerminal,
  nextStatuses,
  type DocumentStatus,
} from './lifecycle.js';

const mask = fc.integer({ min: 0, max: ALL_RIGHTS });
const anyInt = fc.integer();
const ids = ['u1', 'u2', 'g1', 'g2', 'r1'] as const;
const entry: fc.Arbitrary<AclEntry> = fc.oneof(
  fc.record({ principalType: fc.constant('everyone' as const), principalId: fc.constant(null), allowMask: mask, denyMask: mask }),
  fc.record({
    principalType: fc.constantFrom('user' as const, 'group' as const, 'role' as const),
    principalId: fc.constantFrom(...ids),
    allowMask: mask,
    denyMask: mask,
  }),
);
const entries = fc.array(entry, { maxLength: 8 });
const pset = fc.record({
  userId: fc.constantFrom('u1', 'u2'),
  groupIds: fc.subarray(['g1', 'g2']),
  roleIds: fc.subarray(['r1']),
});
const status = fc.constantFrom(...DOCUMENT_STATUSES);

describe('rights (D-02, D-16)', () => {
  it('13 bits in CONC order with wire names', () => {
    expect(Object.values(Rights)).toEqual(RIGHT_WIRE_NAMES.map((_, i) => 1 << i));
    expect(ALL_RIGHTS).toBe(8191);
    expect(toWireNames(Rights.READ_META | Rights.DOWNLOAD)).toEqual(['readMeta', 'download']);
    expect(rightBit('manageRecords')).toBe(4096);
    expect(() => rightBit('nope' as never)).toThrow(/Unknown right/);
    expect(() => fromWireNames(['readMeta', 'bogus'])).toThrow();
  });

  it('presets (CONC §2.1)', () => {
    expect(PRESETS.viewer).toBe(3);
    expect(PRESETS.reader).toBe(7);
    expect(PRESETS.contributor).toBe(7 | 8 | 16 | 32 | 64 | 2048);
    expect(PRESETS.editor).toBe(PRESETS.contributor | 128 | 1024);
    expect(PRESETS.owner).toBe(8191);
    expect(presetOf(7)).toBe('reader');
    expect(presetOf(8191 | 8192)).toBe('owner');
    expect(presetOf(5)).toBeNull();
  });

  it('property: wire names round-trip', () => {
    fc.assert(fc.property(mask, (m) => fromWireNames(toWireNames(m)) === m));
  });

  it('property: normalizeMask keeps 13 bits and is idempotent', () => {
    fc.assert(
      fc.property(anyInt, (m) => {
        const n = normalizeMask(m);
        return n >= 0 && n <= ALL_RIGHTS && normalizeMask(n) === n;
      }),
    );
  });

  it('property: hasRights is subset inclusion', () => {
    fc.assert(fc.property(mask, mask, (a, b) => hasRights(a, b) === ((a | b) === a)));
    expect(hasRights(0, 0)).toBe(true);
  });
});

describe('ACL evaluation', () => {
  const p = principalSet('u1', ['g1'], ['r1']);

  it('matches principals', () => {
    const e = (principalType: AclEntry['principalType'], principalId: string | null): AclEntry => ({ principalType, principalId, allowMask: 1, denyMask: 0 });
    expect(entryMatches(e('everyone', null), p)).toBe(true);
    expect(entryMatches(e('user', 'u1'), p)).toBe(true);
    expect(entryMatches(e('user', 'u2'), p)).toBe(false);
    expect(entryMatches(e('group', 'g1'), p)).toBe(true);
    expect(entryMatches(e('group', null), p)).toBe(false);
    expect(entryMatches(e('role', 'r1'), p)).toBe(true);
    expect(entryMatches(e('role', null), p)).toBe(false);
    expect(entryMatches(e('bogus' as never, 'u1'), p)).toBe(false);
    expect(principalSet('x')).toEqual({ userId: 'x', groupIds: [], roleIds: [] });
  });

  it('OR(allow) & ~OR(deny)', () => {
    const es: AclEntry[] = [
      { principalType: 'everyone', principalId: null, allowMask: PRESETS.reader, denyMask: 0 },
      { principalType: 'group', principalId: 'g1', allowMask: Rights.EDIT_META, denyMask: 0 },
      { principalType: 'user', principalId: 'u2', allowMask: ALL_RIGHTS, denyMask: 0 },
      { principalType: 'role', principalId: 'r1', allowMask: 0, denyMask: Rights.DOWNLOAD },
    ];
    expect(effectiveMask(es, p)).toBe(Rights.READ_META | Rights.READ_CONTENT | Rights.EDIT_META);
    expect(effectiveMask([], p)).toBe(0);
  });

  it('property: equals the reference formula and deny always wins', () => {
    fc.assert(
      fc.property(entries, pset, (es, ps) => {
        const m = es.filter((e) => entryMatches(e, ps));
        const allow = m.reduce((a, e) => a | e.allowMask, 0);
        const deny = m.reduce((a, e) => a | e.denyMask, 0);
        const r = effectiveMask(es, ps);
        return r === (allow & ~deny & ALL_RIGHTS) && (r & deny) === 0;
      }),
    );
  });

  it('property: adding an allow entry never removes rights; adding a deny never adds rights', () => {
    fc.assert(
      fc.property(entries, pset, entry, (es, ps, extra) => {
        const before = effectiveMask(es, ps);
        const withAllow = effectiveMask([...es, { ...extra, denyMask: 0 }], ps);
        const withDeny = effectiveMask([...es, { ...extra, allowMask: 0 }], ps);
        return (withAllow & before) === before && (withDeny & ~before) === 0;
      }),
    );
  });

  it('property: entry order does not matter', () => {
    fc.assert(fc.property(entries, pset, (es, ps) => effectiveMask(es, ps) === effectiveMask([...es].reverse(), ps)));
  });

  it('folderRights clamps', () => {
    expect(folderRights(ALL_RIGHTS | 1 << 20)).toBe(ALL_RIGHTS);
  });

  it('decide: 404 without READ_META, 403 when another right is missing', () => {
    expect(decide(0, Rights.READ_CONTENT)).toBe('not_found');
    expect(decide(Rights.READ_CONTENT, Rights.READ_CONTENT)).toBe('not_found');
    expect(decide(Rights.READ_META, Rights.READ_CONTENT)).toBe('forbidden');
    expect(decide(PRESETS.reader, Rights.DOWNLOAD)).toBe('allow');
    expect(decide(Rights.READ_META, 0)).toBe('allow');
  });
});

describe('document overlays', () => {
  const base: DocumentOverlayContext = { status: 'active', createdBy: 'u1', legalHold: false, lockedBy: null, userId: 'u2' };

  it('in capture: only the uploader (or review/admin) sees the document', () => {
    for (const s of ['captured', 'processing', 'review'] as const) {
      expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: s })).toBe(0);
      expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: s, userId: 'u1' })).toBe(ALL_RIGHTS);
      expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: s, seesCapture: true })).toBe(ALL_RIGHTS);
    }
  });

  it('records, disposed, trashed, failed', () => {
    const rec = applyDocumentOverlays(ALL_RIGHTS, { ...base, status: 'retained' });
    expect(rec & (Rights.EDIT_CONTENT | Rights.EDIT_META | Rights.DELETE)).toBe(0);
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: 'disposition_pending' })).toBe(rec);
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: 'disposed' })).toBe(Rights.READ_META);
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, status: 'trashed' })).toBe(Rights.READ_META | Rights.DELETE);
    const failed = applyDocumentOverlays(ALL_RIGHTS, { ...base, status: 'failed' });
    expect(failed & (Rights.READ_CONTENT | Rights.DOWNLOAD | Rights.EDIT_CONTENT)).toBe(0);
    expect(failed & Rights.EDIT_META).toBe(Rights.EDIT_META);
  });

  it('legal hold strips DELETE; a lock by someone else strips EDIT_CONTENT', () => {
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, legalHold: true }) & Rights.DELETE).toBe(0);
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, lockedBy: 'u1' }) & Rights.EDIT_CONTENT).toBe(0);
    expect(applyDocumentOverlays(ALL_RIGHTS, { ...base, lockedBy: 'u2' })).toBe(ALL_RIGHTS);
  });

  it('property: overlays only ever remove rights', () => {
    fc.assert(
      fc.property(mask, status, fc.boolean(), fc.option(fc.constantFrom('u1', 'u2'), { nil: null }), fc.boolean(), (m, s, hold, lockedBy, sees) => {
        const r = applyDocumentOverlays(m, { status: s, createdBy: 'u1', legalHold: hold, lockedBy, userId: 'u2', seesCapture: sees });
        return (r & ~m) === 0;
      }),
    );
  });
});

describe('lifecycle (CONC §3 + D-10)', () => {
  it('has the amended transitions', () => {
    expect(canTransition('captured', 'processing')).toBe(true);
    expect(canTransition('filed', 'active')).toBe(true);
    expect(canTransition('active', 'disposition_pending')).toBe(true);
    expect(canTransition('captured', 'failed')).toBe(true);
    expect(canTransition('captured', 'filed')).toBe(false);
    expect(canTransition('disposed', 'active')).toBe(false);
    expect(findTransition('processing', 'filed')?.event).toBe('document.filed');
    expect(findTransition('filed', 'in_workflow')?.event).toBeNull();
    expect(nextStatuses('captured').sort()).toEqual(['failed', 'processing', 'trashed']);
    expect(isTerminal('disposed')).toBe(true);
    expect(isTerminal('active')).toBe(false);
  });

  it('assertTransition throws InvalidTransitionError', () => {
    expect(assertTransition('processing', 'filed').to).toBe('filed');
    const err = (() => {
      try {
        assertTransition('active', 'captured');
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(InvalidTransitionError);
    expect(err).toMatchObject({ from: 'active', to: 'captured' });
  });

  it('trash and restore are symmetric', () => {
    for (const s of TRASHABLE) {
      expect(canTransition(s, 'trashed')).toBe(true);
      expect(canTransition('trashed', s)).toBe(true);
    }
    expect(canTransition('retained', 'trashed')).toBe(false);
  });

  it('property: no self-transitions, only a restore re-enters captured, events are <aggregate>.<snake>', () => {
    fc.assert(fc.property(status, status, (a, b) => !(a === b && canTransition(a, b)) && (a === 'trashed' || !canTransition(a, 'captured'))));
    for (const t of TRANSITIONS) if (t.event) expect(t.event).toMatch(/^[a-z]+\.[a-z_]+$/);
  });

  it('property: every status is reachable from captured, disposed is the only terminal', () => {
    const seen = new Set<DocumentStatus>(['captured']);
    const queue: DocumentStatus[] = ['captured'];
    while (queue.length) {
      for (const n of nextStatuses(queue.shift()!)) {
        if (seen.has(n)) continue;
        seen.add(n);
        queue.push(n);
      }
    }
    expect([...seen].sort()).toEqual([...DOCUMENT_STATUSES].sort());
    expect(DOCUMENT_STATUSES.filter(isTerminal)).toEqual(['disposed']);
  });

  it('edit rules', () => {
    expect(DOCUMENT_STATUSES.filter(canAddVersion)).toEqual(['filed', 'in_workflow', 'active']);
    expect(canEditMetadata('active')).toBe(true);
    expect(canEditMetadata('retained')).toBe(false);
    expect(canEditMetadata('trashed')).toBe(false);
    expect(DOCUMENT_STATUSES.filter(isContentFrozen)).toEqual(['retained', 'disposition_pending', 'disposed']);
    expect(DOCUMENT_STATUSES.filter(isInCapture)).toEqual(['captured', 'processing', 'review']);
  });
});
