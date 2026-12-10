import { describe, expect, it } from 'vitest';
import { DOCUMENT_STATUSES as WIRE_STATUSES, RIGHT_NAMES } from '@dms/contracts';
import { EVENTS as REGISTRY_EVENTS } from '@dms/contracts/events';
import { DOCUMENT_STATUSES, TRANSITIONS } from '@dms/domain/lifecycle';
import { RIGHT_WIRE_NAMES } from '@dms/domain/rights';
import { ViewDedupe } from './audit/view-dedupe.js';
import { requestHash } from './platform/idempotency.service.js';

describe('contracts ↔ domain', () => {
  it('right wire names and statuses agree', () => {
    expect([...RIGHT_NAMES]).toEqual([...RIGHT_WIRE_NAMES]);
    expect([...WIRE_STATUSES]).toEqual([...DOCUMENT_STATUSES]);
  });

  it('every lifecycle event has a registered payload schema', () => {
    const types = new Set<string>(REGISTRY_EVENTS.map((e) => e.type));
    for (const t of TRANSITIONS) if (t.event && !t.event.startsWith('workflow.')) expect(types.has(t.event)).toBe(true);
  });
});

describe('ViewDedupe (D-11)', () => {
  it('records one view per user/doc/version per window, again after another action or the window', () => {
    let now = 0;
    const d = new ViewDedupe(1000, 100, () => now);
    expect(d.shouldRecord('t', 'u', 'doc', 1)).toBe(true);
    expect(d.shouldRecord('t', 'u', 'doc', 1)).toBe(false);
    expect(d.shouldRecord('t', 'u', 'doc', 2)).toBe(true);
    expect(d.shouldRecord('t', 'other', 'doc', 1)).toBe(true);
    expect(d.shouldRecord('t2', 'u', 'doc', 1)).toBe(true);
    d.touch('t', 'doc');
    expect(d.shouldRecord('t', 'u', 'doc', 1)).toBe(true);
    expect(d.shouldRecord('t', 'u', 'doc', 1)).toBe(false);
    now = 1000;
    expect(d.shouldRecord('t', 'u', 'doc', 1)).toBe(true);
  });

  it('is bounded', () => {
    const d = new ViewDedupe(60_000, 3);
    for (let i = 0; i < 10; i++) d.shouldRecord('t', 'u', `doc${i}`, 1);
    expect(d.shouldRecord('t', 'u', 'doc0', 1)).toBe(true); // evicted
    expect(d.shouldRecord('t', 'u', 'doc9', 1)).toBe(false);
  });
});

describe('requestHash (T1.08)', () => {
  it('ignores key order and undefined fields, sees every value', () => {
    const a = requestHash({ method: 'POST', route: '/x/:id', params: { id: '1' }, body: { a: 1, b: [1, { c: 2 }] } });
    const b = requestHash({ method: 'POST', route: '/x/:id', params: { id: '1' }, body: { b: [1, { c: 2 }], a: 1, z: undefined } });
    expect(a).toBe(b);
    expect(requestHash({ method: 'POST', route: '/x/:id', params: { id: '2' }, body: { a: 1, b: [1, { c: 2 }] } })).not.toBe(a);
    expect(requestHash({ method: 'POST', route: '/x/:id', params: { id: '1' }, body: { a: 1, b: [{ c: 2 }, 1] } })).not.toBe(a);
  });
});
