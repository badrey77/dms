import type { AuditEvent, RetentionScheduleOutput } from '../generated/model';
import { recordsOf, refreshRecords } from './phase14state';
import { newId, type DispState, type MockWorld } from './world';

export const dispOf = (w: MockWorld): DispState => (w.disp ??= { batches: [], stubs: {}, audit: [], exports: {} });

const YEAR_MS = 365.25 * 24 * 3600 * 1000;
/** The workspace clock: `dms.mock.clockYears` years ahead (the phase15 sample starts 8 years ahead, like `pnpm demo:clock +8y`). */
export function mockNow(): number {
  let v: string | null = null;
  try {
    v = typeof localStorage === 'undefined' ? null : localStorage.getItem('dms.mock.clockYears');
  } catch {
    /* access denied */
  }
  const years = v === null ? 8 : Number(v) || 0;
  return Date.now() + years * YEAR_MS;
}

const ACTORS = ['alice', 'bob', 'rita', 'admin'] as const;
const ACTIONS: Array<[string, string]> = [
  ['document.viewed', 'document'],
  ['document.created', 'document'],
  ['document.updated', 'document'],
  ['document.downloaded', 'document'],
  ['folder.created', 'folder'],
  ['auth.login', 'session'],
  ['search.executed', 'search'],
];

export function pushAudit(w: MockWorld, e: { action: string; actor: { id: string; displayName: string } | null; resourceType: string; resourceId?: string | null; documentId?: string | null; details?: Record<string, unknown>; at?: number }) {
  const st = dispOf(w);
  st.audit.unshift({
    id: newId(w),
    action: e.action,
    actor: { id: e.actor?.id ?? null, type: e.actor ? 'user' : 'system', displayName: e.actor?.displayName ?? null },
    details: e.details ?? {},
    documentId: e.documentId ?? null,
    ip: '10.0.0.7',
    occurredAt: new Date(e.at ?? Date.now()).toISOString(),
    onBehalfOf: null,
    outcome: 'success',
    requestId: `req-${st.audit.length + 1}`,
    resourceId: e.resourceId ?? null,
    resourceType: e.resourceType,
    sealSeq: st.audit.length + 1,
    userAgent: 'Mozilla/5.0',
    versionNo: null,
  } as AuditEvent);
}

/**
 * `dms.mock.sample=phase15` on top of the Phase 14 seed: schedule INV-7Y (7 years, destroy, approval required) on the Invoice template, the
 * hold "Case 2026-17" on INV-5001, the clock 8 years ahead (every other invoice is due), and a month of audit events.
 */
export function seedDispositionDemo(world: MockWorld) {
  const st = recordsOf(world);
  const at = Date.parse('2026-12-10T09:00:00.000Z');
  const hold = st.holds[0];
  if (hold) hold.name = 'Case 2026-17';
  const sched: RetentionScheduleOutput = {
    id: newId(world),
    code: 'INV-7Y',
    name: 'Invoices, 7 years',
    description: null,
    trigger: 'created',
    period: 'P7Y',
    periodParts: { years: 7, months: 0, days: 0 },
    action: 'destroy',
    approvalRequired: true,
    assignments: { templates: 1, folders: 0, documents: 0 },
    rowVersion: 1,
    createdAt: new Date(at).toISOString(),
    updatedAt: new Date(at).toISOString(),
  };
  st.schedules.push(sched);
  const invoice = [...(world.templates?.values() ?? [])].find((t) => t.name === 'Invoice');
  if (invoice) st.assignments.push({ scheduleId: sched.id, targetType: 'template', targetId: invoice.id, createdAt: new Date(at).toISOString() });
  refreshRecords(world);
  const people = ACTORS.map((u) => world.dir.users.find((x) => x.username === u)?.user).filter((u): u is NonNullable<typeof u> => !!u);
  const docs = [...world.documents.values()].map((m) => m.doc);
  for (let i = 0; i < 400; i++) {
    const [action, resourceType] = ACTIONS[i % ACTIONS.length]!;
    const who = people[i % people.length]!;
    const d = docs[i % Math.max(docs.length, 1)];
    pushAudit(world, {
      action,
      actor: who,
      resourceType,
      resourceId: resourceType === 'document' ? (d?.id ?? null) : null,
      documentId: resourceType === 'document' ? (d?.id ?? null) : null,
      details: d ? { name: d.name } : {},
      at: Date.now() - (400 - i) * 3_600_000,
    });
  }
  // Oldest first was pushed with unshift: restore newest first by time.
  dispOf(world).audit.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : -1));
}
