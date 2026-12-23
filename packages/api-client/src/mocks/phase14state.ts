import type { ActionReasonOutput, DocumentActionsOutput, RetentionScheduleOutput } from '../generated/model';
import { MOCK_IDS } from './identity';
import { ALL_RIGHTS, newId, openActions, type MockHold, type MockWorld, type RecordsState } from './world';

const iso = (ms = Date.now()) => new Date(ms).toISOString();

export const recordsOf = (w: MockWorld): RecordsState => (w.records ??= { schedules: [], assignments: [], holds: [], declared: {} });
const holdRef = (h: { id: string; name: string }) => ({ id: h.id, name: h.name });

const OPEN = { allowed: true, reason: null } as const;

/** Recomputes `holds`, `legalHold`, `isRecord` and `actions` of every document from the active holds and the record state. */
export function refreshRecords(world: MockWorld) {
  const st = recordsOf(world);
  const active = st.holds.filter((h) => h.status === 'active');
  for (const md of world.documents.values()) {
    if (md.doc.status === 'disposed') continue;
    const holds = active.filter((h) => h.items.some((i) => i.documentId === md.doc.id)).map(holdRef);
    const isRecord = md.doc.status === 'retained';
    md.doc.holds = holds;
    md.doc.legalHold = holds.length > 0;
    md.doc.isRecord = isRecord;
    const frozen: ActionReasonOutput = { code: 'RECORD_FROZEN' };
    const blocked = { allowed: false, reason: frozen };
    const open = openActions();
    const del: DocumentActionsOutput['delete'] = holds.length
      ? { allowed: false, reason: { code: 'LEGAL_HOLD_ACTIVE', holds } }
      : isRecord
        ? blocked
        : { ...OPEN };
    md.doc.actions = isRecord
      ? { delete: del, checkOut: blocked, checkIn: blocked, editContent: blocked, editMetadata: blocked, redact: blocked, restoreVersion: blocked }
      : { ...open, delete: del };
  }
}


/* ------------------------------------------------------------------ seed */

/**
 * `dms.mock.sample=phase14` on top of the Phase 12 seed: rita (records manager) owns Finance, the hold "Audit 2025" holds INV-5001, INV-5003
 * is a declared record, and one schedule "FIN-10Y" is already assigned to the Archive folder.
 */
export function seedRecordsDemo(world: MockWorld) {
  const st = recordsOf(world);
  const finance = [...world.folders.values()].find((f) => f.path === '/Finance');
  if (finance) {
    const entries = world.acls.get(finance.id) ?? [];
    world.acls.set(finance.id, [...entries, { type: 'user', id: MOCK_IDS.rita, rights: [...ALL_RIGHTS] }]);
  }
  const byName = (name: string) => [...world.documents.values()].find((md) => md.doc.name === name);
  const at = Date.parse('2026-12-10T09:00:00.000Z');
  const held = byName('INV-5001.pdf');
  const record = byName('INV-5003 Globex.pdf');
  const owner = world.dir.users.find((u) => u.username === 'rita')?.user ?? world.tenant.user;
  const archive = [...world.folders.values()].find((f) => f.path === '/Finance/Archive');
  const fin: RetentionScheduleOutput = {
    id: newId(world),
    code: 'FIN-10Y',
    name: 'Finance records, 10 years',
    description: null,
    trigger: 'filed',
    period: 'P10Y',
    periodParts: { years: 10, months: 0, days: 0 },
    action: 'review',
    approvalRequired: false,
    assignments: { templates: 0, folders: 0, documents: 0 },
    rowVersion: 1,
    createdAt: iso(at),
    updatedAt: iso(at),
  };
  st.schedules.push(fin);
  if (archive) st.assignments.push({ scheduleId: fin.id, targetType: 'folder', targetId: archive.id, createdAt: iso(at) });
  if (held) {
    st.holds.push({
      id: newId(world),
      name: 'Audit 2025',
      description: 'External audit of 2025 invoices',
      status: 'active',
      scope: { folders: [], searches: [], documents: [held.doc.id] },
      scopeLabels: { folders: [], searches: [], documents: [{ id: held.doc.id, name: held.doc.name }] },
      itemCount: 1,
      createdAt: iso(at),
      createdBy: owner,
      releasedAt: null,
      releasedBy: null,
      releaseReason: null,
      reconciledAt: iso(at),
      rowVersion: 1,
      items: [{ documentId: held.doc.id, source: 'document', addedAt: iso(at) }],
    } as MockHold);
  }
  if (record) {
    record.doc.status = 'retained' as typeof record.doc.status;
    st.declared[record.doc.id] = { at: iso(at), by: owner };
  }
  refreshRecords(world);
}
