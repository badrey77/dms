import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  ActionReasonOutput,
  DocumentActionsOutput,
  DocumentRecordsOutput,
  HeldItemOutput,
  RetentionAssignmentOutput,
  RetentionImpactOutput,
  RetentionScheduleOutput,
} from '../generated/model';
import { problem, storage } from './common';
import { MOCK_IDS, permissionsOf } from './identity';
import { ctx, docCtx, type Ctx } from './phase1';
import {
  addActivity,
  bumpDoc,
  newId,
  openActions,
  rightsFor,
  type MockDoc,
  type MockHold,
  type MockWorld,
  type RecordsState,
} from './world';
import { ALL_RIGHTS } from './world';
import { docBody } from './phase1';
import { etagOf } from './world';

const iso = (ms = Date.now()) => new Date(ms).toISOString();

/**
 * Phase 14 mock endpoints (UI stream): retention schedules (A7), the records tab (S23), legal holds (S22) and the lifecycle guards that answer
 * `409 RECORD_FROZEN` / `409 LEGAL_HOLD_ACTIVE`. Contract: docs/planning/phase14-interfaces.md. State lives in `world.records`.
 *
 * Knob: `dms.mock.records.force409 = RECORD_FROZEN | LEGAL_HOLD_ACTIVE` makes every guarded mutation answer that 409 whatever the document's
 * state (a stale screen: the UI showed the action as allowed). Seed: `dms.mock.sample=phase14` (invoices of Finance / Invoices 2026, rita as
 * records manager, a hold "Audit 2025" on one invoice, one record).
 */

type TargetType = 'template' | 'folder' | 'document';

export const recordsOf = (w: MockWorld): RecordsState => (w.records ??= { schedules: [], assignments: [], holds: [], declared: {} });

const needs = (c: Ctx, permission: string) => !permissionsOf(c.world.dir, c.me).includes(permission);
const denied = () => problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'You do not have the permission for this.');
const notFound = (what: string) => problem(404, 'NOT_FOUND', `${what} not found`);
const holdRef = (h: { id: string; name: string }) => ({ id: h.id, name: h.name });

/* ------------------------------------------------------------------ guards */

const OPEN = { allowed: true, reason: null } as const;

/** Recomputes `holds`, `legalHold`, `isRecord` and `actions` of every document from the active holds and the record state. */
export function refreshRecords(world: MockWorld) {
  const st = recordsOf(world);
  const active = st.holds.filter((h) => h.status === 'active');
  for (const md of world.documents.values()) {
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

const forced = (): 'RECORD_FROZEN' | 'LEGAL_HOLD_ACTIVE' | null => {
  const v = storage().getItem('dms.mock.records.force409');
  return v === 'RECORD_FROZEN' || v === 'LEGAL_HOLD_ACTIVE' ? v : null;
};

function guardProblem(reason: ActionReasonOutput, action: string) {
  if (reason.code === 'LEGAL_HOLD_ACTIVE') {
    return problem(409, 'LEGAL_HOLD_ACTIVE', 'Document is under legal hold', `Under legal hold: ${reason.holds.map((h) => h.name).join(', ')}`, { holds: reason.holds });
  }
  return problem(409, 'RECORD_FROZEN', 'Record: content frozen', 'Record: content frozen', { action });
}

/** A guard placed before the real handler: a 409 when the action is blocked, nothing (the request falls through) otherwise. */
export function guardResponse(c: Ctx, md: MockDoc, action: keyof DocumentActionsOutput, kind: string): Response | undefined {
  const force = forced();
  if (force === 'RECORD_FROZEN') return guardProblem({ code: 'RECORD_FROZEN' }, kind);
  if (force === 'LEGAL_HOLD_ACTIVE') return guardProblem({ code: 'LEGAL_HOLD_ACTIVE', holds: md.doc.holds.length ? md.doc.holds : [{ id: newId(c.world), name: 'Case 2026-17' }] }, kind);
  const reason = md.doc.actions[action].reason;
  return reason ? guardProblem(reason, kind) : undefined;
}

function guarded(method: 'post' | 'put' | 'patch' | 'delete', path: string, action: keyof DocumentActionsOutput, kind: string, when?: (request: Request) => Promise<boolean>): HttpHandler {
  return http[method](path, async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return undefined;
    const md = c.world.documents.get(String(params.id));
    if (!md) return undefined;
    if (when && !(await when(request.clone()))) return undefined;
    return guardResponse(c, md, action, kind);
  });
}

/* ------------------------------------------------------------------ retention */

/** `P7Y`, `P1Y6M`, `P90D` -> parts. */
function parts(period: string) {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?$/.exec(period);
  return { years: Number(m?.[1] ?? 0), months: Number(m?.[2] ?? 0), days: Number(m?.[3] ?? 0) };
}

function periodOf(body: { period?: string; periodParts?: { years: number; months: number; days: number } }) {
  const p = body.periodParts ?? parts(body.period ?? 'P0D');
  const text = `P${p.years ? `${p.years}Y` : ''}${p.months ? `${p.months}M` : ''}${p.days ? `${p.days}D` : ''}`;
  return { period: text === 'P' ? 'P0D' : text, periodParts: p };
}

function addPeriod(from: string, p: { years: number; months: number; days: number }): string {
  const d = new Date(from);
  d.setUTCFullYear(d.getUTCFullYear() + p.years);
  d.setUTCMonth(d.getUTCMonth() + p.months);
  d.setUTCDate(d.getUTCDate() + p.days);
  return d.toISOString();
}

const folderPathOf = (w: MockWorld, folderId: string) => w.folders.get(folderId)?.path ?? '';
const isUnder = (path: string, ancestor: string) => ancestor === '/' || path === ancestor || path.startsWith(`${ancestor}/`);

interface Resolved {
  schedule: RetentionScheduleOutput;
  source: { type: TargetType; id: string; name: string | null };
  depth: number;
}

/** document > nearest folder > template; `depth` orders folder assignments (deeper = nearer). */
function resolve(w: MockWorld, md: MockDoc): Resolved | null {
  const st = recordsOf(w);
  const sched = (id: string) => st.schedules.find((s) => s.id === id);
  const onDoc = st.assignments.find((a) => a.targetType === 'document' && a.targetId === md.doc.id);
  if (onDoc && sched(onDoc.scheduleId)) return { schedule: sched(onDoc.scheduleId)!, source: { type: 'document', id: md.doc.id, name: md.doc.name }, depth: 999 };
  const path = folderPathOf(w, md.doc.folderId);
  let best: { a: (typeof st.assignments)[number]; len: number } | null = null;
  for (const a of st.assignments) {
    if (a.targetType !== 'folder') continue;
    const f = w.folders.get(a.targetId);
    if (f && isUnder(path, f.path) && (!best || f.path.length > best.len)) best = { a, len: f.path.length };
  }
  if (best && sched(best.a.scheduleId)) {
    const f = w.folders.get(best.a.targetId)!;
    return { schedule: sched(best.a.scheduleId)!, source: { type: 'folder', id: f.id, name: f.path }, depth: best.len };
  }
  const tpl = md.doc.template ? st.assignments.find((a) => a.targetType === 'template' && a.targetId === md.doc.template!.id) : undefined;
  if (tpl && sched(tpl.scheduleId)) return { schedule: sched(tpl.scheduleId)!, source: { type: 'template', id: tpl.targetId, name: md.doc.template!.name }, depth: 0 };
  return null;
}

function startOf(w: MockWorld, md: MockDoc, s: RetentionScheduleOutput): string | null {
  if (s.trigger === 'created' || s.trigger === 'filed') return md.doc.createdAt;
  if (s.trigger === 'declared') return recordsOf(w).declared[md.doc.id]?.at ?? null;
  return null;
}

function inScope(w: MockWorld, targetType: TargetType, targetId: string): MockDoc[] {
  const live = [...w.documents.values()].filter((md) => md.doc.status !== 'trashed');
  if (targetType === 'document') return live.filter((md) => md.doc.id === targetId);
  if (targetType === 'template') return live.filter((md) => md.doc.template?.id === targetId);
  const f = w.folders.get(targetId);
  return f ? live.filter((md) => isUnder(folderPathOf(w, md.doc.folderId), f.path)) : [];
}

function impact(w: MockWorld, s: RetentionScheduleOutput, targetType: TargetType, targetId: string): RetentionImpactOutput {
  const docs = inScope(w, targetType, targetId);
  const targetDepth = targetType === 'folder' ? (w.folders.get(targetId)?.path.length ?? 0) : 0;
  let affected = 0;
  let changing = 0;
  let overridden = 0;
  let unchanged = 0;
  const sample: RetentionImpactOutput['sample'] = [];
  for (const md of docs) {
    const eff = resolve(w, md);
    if (eff?.schedule.id === s.id) {
      unchanged++;
      continue;
    }
    const nearer = eff && (targetType === 'template' ? eff.source.type !== 'template' : targetType === 'folder' ? eff.source.type === 'document' || (eff.source.type === 'folder' && eff.depth > targetDepth) : false);
    if (nearer) {
      overridden++;
      continue;
    }
    affected++;
    if (eff) changing++;
    if (sample.length < 10) sample.push({ id: md.doc.id, name: md.doc.name, folderPath: folderPathOf(w, md.doc.folderId), currentScheduleCode: eff?.schedule.code ?? null });
  }
  return { scheduleId: s.id, targetType, targetId, inScope: docs.length, affected, changing, overridden, unchanged, sample };
}

function withCounts(st: RecordsState, s: RetentionScheduleOutput): RetentionScheduleOutput {
  const mine = st.assignments.filter((a) => a.scheduleId === s.id);
  const n = (t: TargetType) => mine.filter((a) => a.targetType === t).length;
  return { ...s, assignments: { templates: n('template'), folders: n('folder'), documents: n('document') } };
}

function assignmentView(w: MockWorld, a: RecordsState['assignments'][number]): RetentionAssignmentOutput {
  let targetName: string | null = null;
  let targetPath: string | null = null;
  if (a.targetType === 'template') targetName = w.templates?.get(a.targetId)?.name ?? null;
  if (a.targetType === 'folder') {
    const f = w.folders.get(a.targetId);
    targetName = f?.name ?? null;
    targetPath = f?.path ?? null;
  }
  if (a.targetType === 'document') {
    const md = w.documents.get(a.targetId);
    targetName = md?.doc.name ?? null;
    targetPath = md ? folderPathOf(w, md.doc.folderId) : null;
  }
  return { scheduleId: a.scheduleId, targetType: a.targetType, targetId: a.targetId, targetName, targetPath, createdAt: a.createdAt };
}

function scheduleCtx(request: Request, permission = 'records.manage'): (Ctx & { st: RecordsState }) | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  if (needs(c, permission)) return denied();
  return { ...c, st: recordsOf(c.world) };
}

const retentionHandlers: HttpHandler[] = [
  http.get('*/api/v1/retention-schedules', ({ request }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const q = new URL(request.url).searchParams.get('q')?.toLowerCase() ?? '';
    const items = c.st.schedules.filter((s) => !q || s.code.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)).map((s) => withCounts(c.st, s));
    return HttpResponse.json({ items, nextCursor: null });
  }),
  http.post('*/api/v1/retention-schedules', async ({ request }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const b = (await request.json()) as { code: string; name: string; description?: string | null; trigger: RetentionScheduleOutput['trigger']; period?: string; periodParts?: { years: number; months: number; days: number }; action: RetentionScheduleOutput['action']; approvalRequired?: boolean };
    if (c.st.schedules.some((s) => s.code.toLowerCase() === b.code.toLowerCase())) return problem(409, 'NAME_CONFLICT', 'Code already used', 'A schedule with this code exists.');
    const p = periodOf(b);
    if (p.period === 'P0D') return problem(400, 'VALIDATION_FAILED', 'The period must not be empty');
    const now = iso();
    const s: RetentionScheduleOutput = {
      id: newId(c.world),
      code: b.code,
      name: b.name,
      description: b.description ?? null,
      trigger: b.trigger,
      period: p.period,
      periodParts: p.periodParts,
      action: b.action,
      approvalRequired: b.approvalRequired ?? false,
      assignments: { templates: 0, folders: 0, documents: 0 },
      rowVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    c.st.schedules.push(s);
    return HttpResponse.json(s, { status: 201, headers: { ETag: etagOf(1) } });
  }),
  http.get('*/api/v1/retention-schedules/:id', ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const s = c.st.schedules.find((x) => x.id === params.id);
    return s ? HttpResponse.json(withCounts(c.st, s), { headers: { ETag: etagOf(s.rowVersion) } }) : notFound('Schedule');
  }),
  http.patch('*/api/v1/retention-schedules/:id', async ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const s = c.st.schedules.find((x) => x.id === params.id);
    if (!s) return notFound('Schedule');
    const b = (await request.json()) as Partial<RetentionScheduleOutput> & { periodParts?: { years: number; months: number; days: number } };
    if (b.name !== undefined) s.name = b.name;
    if (b.description !== undefined) s.description = b.description;
    if (b.trigger) s.trigger = b.trigger;
    if (b.action) s.action = b.action;
    if (b.approvalRequired !== undefined) s.approvalRequired = b.approvalRequired;
    if (b.periodParts || b.period) Object.assign(s, periodOf(b));
    s.rowVersion++;
    s.updatedAt = iso();
    return HttpResponse.json(withCounts(c.st, s), { headers: { ETag: etagOf(s.rowVersion) } });
  }),
  http.delete('*/api/v1/retention-schedules/:id', ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const s = c.st.schedules.find((x) => x.id === params.id);
    if (!s) return notFound('Schedule');
    const n = c.st.assignments.filter((a) => a.scheduleId === s.id).length;
    if (n > 0) return problem(409, 'CONFLICT', 'The schedule is assigned', `It is assigned to ${n} targets.`);
    c.st.schedules = c.st.schedules.filter((x) => x.id !== s.id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('*/api/v1/retention-schedules/:id/assignments', ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    if (!c.st.schedules.some((x) => x.id === params.id)) return notFound('Schedule');
    return HttpResponse.json({ items: c.st.assignments.filter((a) => a.scheduleId === params.id).map((a) => assignmentView(c.world, a)) });
  }),
  http.post('*/api/v1/retention-schedules/:id/assignments', async ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const s = c.st.schedules.find((x) => x.id === params.id);
    if (!s) return notFound('Schedule');
    const b = (await request.json()) as { targetType: TargetType; targetId: string };
    const exists = b.targetType === 'template' ? c.world.templates?.has(b.targetId) : b.targetType === 'folder' ? c.world.folders.has(b.targetId) : c.world.documents.has(b.targetId);
    if (!exists) return problem(400, 'VALIDATION_FAILED', 'Unknown target');
    if (b.targetType === 'template' && c.world.templates?.get(b.targetId)?.status === 'retired') return problem(422, 'RECORD_RULE_FAILED', 'The template is retired');
    const prev = c.st.assignments.find((a) => a.targetType === b.targetType && a.targetId === b.targetId);
    c.st.assignments = c.st.assignments.filter((a) => a !== prev);
    const row = { scheduleId: s.id, targetType: b.targetType, targetId: b.targetId, createdAt: iso() };
    c.st.assignments.push(row);
    const view = assignmentView(c.world, row);
    return HttpResponse.json({ ...view, replacedScheduleId: prev?.scheduleId ?? null, recomputeQueued: false }, { status: 201 });
  }),
  http.delete('*/api/v1/retention-schedules/:id/assignments/:targetType/:targetId', ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const before = c.st.assignments.length;
    c.st.assignments = c.st.assignments.filter((a) => !(a.scheduleId === params.id && a.targetType === params.targetType && a.targetId === params.targetId));
    return c.st.assignments.length === before ? notFound('Assignment') : new HttpResponse(null, { status: 204 });
  }),
  http.post('*/api/v1/retention-schedules/:id/impact', async ({ request, params }) => {
    const c = scheduleCtx(request);
    if (c instanceof Response) return c;
    const s = c.st.schedules.find((x) => x.id === params.id);
    if (!s) return notFound('Schedule');
    const b = (await request.json()) as { targetType: TargetType; targetId: string };
    return HttpResponse.json(impact(c.world, s, b.targetType, b.targetId));
  }),
];

/* ------------------------------------------------------------------ records tab and declare */

function recordsBody(c: Ctx, md: MockDoc): DocumentRecordsOutput {
  const st = recordsOf(c.world);
  const eff = resolve(c.world, md);
  const rights = rightsFor(c.world, c.me, 'document', md.doc.id);
  const decl = st.declared[md.doc.id];
  const startAt = eff ? startOf(c.world, md, eff.schedule) : null;
  const manage = rights.includes('manageRecords');
  return {
    documentId: md.doc.id,
    status: md.doc.status as DocumentRecordsOutput['status'],
    isRecord: md.doc.isRecord,
    declaredAt: decl?.at ?? null,
    declaredBy: decl?.by ?? null,
    retention: eff
      ? {
          schedule: {
            id: eff.schedule.id,
            code: eff.schedule.code,
            name: eff.schedule.name,
            trigger: eff.schedule.trigger,
            period: eff.schedule.period,
            action: eff.schedule.action,
            approvalRequired: eff.schedule.approvalRequired,
          },
          source: eff.source,
          startAt,
          dueAt: startAt ? addPeriod(startAt, eff.schedule.periodParts ?? parts(eff.schedule.period)) : null,
          awaitingTrigger: startAt === null,
          computedAt: iso(),
        }
      : null,
    holds: md.doc.holds,
    actions: md.doc.actions,
    canDeclare: manage && md.doc.status === 'active' && !md.doc.isRecord,
    canAssign: manage && permissionsOf(c.world.dir, c.me).includes('records.manage'),
  } as DocumentRecordsOutput;
}

const recordHandlers: HttpHandler[] = [
  http.get('*/api/v1/documents/:id/records', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    refreshRecords(c.world);
    return HttpResponse.json(recordsBody(c, c.md));
  }),
  http.post('*/api/v1/documents/:id/declare-record', ({ request, params }) => {
    const c = docCtx(request, params.id, 'manageRecords');
    if (c instanceof Response) return c;
    const { md } = c;
    if (md.doc.isRecord) return HttpResponse.json(docBody(md, c.rights), { headers: { ETag: etagOf(md.rowVersion) } });
    if (md.doc.status !== 'active') return problem(409, 'INVALID_TRANSITION', 'The document cannot be declared a record', 'Only an active document can be declared a record.');
    if (md.doc.lock && md.doc.lock.lockedBy.id !== c.user.id) return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out');
    md.doc.lock = null;
    md.doc.status = 'retained' as typeof md.doc.status;
    recordsOf(c.world).declared[md.doc.id] = { at: iso(), by: c.user };
    bumpDoc(md);
    addActivity(c.world, md, 'document.record_declared', c.user, null);
    refreshRecords(c.world);
    return HttpResponse.json(docBody(md, c.rights), { headers: { ETag: etagOf(md.rowVersion) } });
  }),
];

/* ------------------------------------------------------------------ legal holds */

function materialise(w: MockWorld, h: MockHold) {
  const now = iso();
  const have = new Set(h.items.map((i) => i.documentId));
  const add = (md: MockDoc, source: MockHold['items'][number]['source']) => {
    if (md.doc.status === 'trashed' || have.has(md.doc.id)) return;
    have.add(md.doc.id);
    h.items.push({ documentId: md.doc.id, source, addedAt: now });
  };
  for (const f of h.scope.folders) for (const md of inScope(w, 'folder', f.id)) add(md, 'folder');
  for (const id of h.scope.documents) {
    const md = w.documents.get(id);
    if (md) add(md, 'document');
  }
  h.itemCount = h.items.length;
  h.reconciledAt = now;
}

function labels(w: MockWorld, scope: MockHold['scope']): MockHold['scopeLabels'] {
  return {
    folders: scope.folders.map((f) => ({ id: f.id, name: w.folders.get(f.id)?.name ?? f.id, path: w.folders.get(f.id)?.path ?? '' })),
    searches: scope.searches.map((s) => ({ id: s.id, name: w.savedSearches?.get(s.id)?.name ?? s.id })),
    documents: scope.documents.map((id) => ({ id, name: w.documents.get(id)?.doc.name ?? id })),
  } as MockHold['scopeLabels'];
}

const holdView = (h: MockHold) => {
  const { items: _items, ...wire } = h;
  return wire;
};

function holdCtx(request: Request): (Ctx & { st: RecordsState }) | Response {
  return scheduleCtx(request, 'records.legal_hold');
}

const holdHandlers: HttpHandler[] = [
  http.get('*/api/v1/legal-holds', ({ request }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const status = new URL(request.url).searchParams.get('status');
    const items = [...c.st.holds].filter((h) => !status || h.status === status).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(holdView);
    return HttpResponse.json({ items, nextCursor: null });
  }),
  http.post('*/api/v1/legal-holds', async ({ request }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const b = (await request.json()) as { name: string; description?: string | null; scope: Partial<MockHold['scope']> };
    if (c.st.holds.some((h) => h.status === 'active' && h.name.toLowerCase() === b.name.toLowerCase())) return problem(409, 'NAME_CONFLICT', 'A hold with this name is active');
    const scope = { folders: b.scope.folders ?? [], searches: b.scope.searches ?? [], documents: b.scope.documents ?? [] };
    if (scope.folders.length + scope.searches.length + scope.documents.length === 0) return problem(400, 'VALIDATION_FAILED', 'The scope is empty');
    const now = iso();
    const h: MockHold = {
      id: newId(c.world),
      name: b.name,
      description: b.description ?? null,
      status: 'active',
      scope,
      scopeLabels: labels(c.world, scope),
      itemCount: 0,
      createdAt: now,
      createdBy: c.user,
      releasedAt: null,
      releasedBy: null,
      releaseReason: null,
      reconciledAt: null,
      rowVersion: 1,
      items: [],
    } as MockHold;
    materialise(c.world, h);
    c.st.holds.push(h);
    refreshRecords(c.world);
    return HttpResponse.json(holdView(h), { status: 201, headers: { ETag: etagOf(1) } });
  }),
  http.get('*/api/v1/legal-holds/:id', ({ request, params }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const h = c.st.holds.find((x) => x.id === params.id);
    return h ? HttpResponse.json(holdView(h), { headers: { ETag: etagOf(h.rowVersion) } }) : notFound('Legal hold');
  }),
  http.patch('*/api/v1/legal-holds/:id', async ({ request, params }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const h = c.st.holds.find((x) => x.id === params.id);
    if (!h) return notFound('Legal hold');
    if (h.status === 'released') return problem(409, 'INVALID_TRANSITION', 'The hold is released');
    const b = (await request.json()) as { name?: string; description?: string | null; scope?: Partial<MockHold['scope']> };
    if (b.name !== undefined) h.name = b.name;
    if (b.description !== undefined) h.description = b.description;
    if (b.scope) {
      h.scope = { folders: b.scope.folders ?? [], searches: b.scope.searches ?? [], documents: b.scope.documents ?? [] };
      h.items = [];
      materialise(c.world, h);
      h.scopeLabels = labels(c.world, h.scope);
    }
    h.rowVersion++;
    refreshRecords(c.world);
    return HttpResponse.json(holdView(h), { headers: { ETag: etagOf(h.rowVersion) } });
  }),
  http.post('*/api/v1/legal-holds/:id/release', async ({ request, params }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const h = c.st.holds.find((x) => x.id === params.id);
    if (!h) return notFound('Legal hold');
    const b = (await request.json().catch(() => ({}))) as { reason?: string };
    if (!b.reason?.trim()) return problem(400, 'VALIDATION_FAILED', 'A reason is required');
    if (h.status === 'released') return problem(409, 'INVALID_TRANSITION', 'The hold is already released');
    h.status = 'released';
    h.releasedAt = iso();
    h.releasedBy = c.user;
    h.releaseReason = b.reason;
    h.rowVersion++;
    refreshRecords(c.world);
    return HttpResponse.json(holdView(h), { headers: { ETag: etagOf(h.rowVersion) } });
  }),
  http.get('*/api/v1/legal-holds/:id/items', ({ request, params }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const h = c.st.holds.find((x) => x.id === params.id);
    if (!h) return notFound('Legal hold');
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const readable: HeldItemOutput[] = [];
    for (const i of h.items) {
      const md = c.world.documents.get(i.documentId);
      if (!md || !rightsFor(c.world, c.me, 'document', md.doc.id).includes('readMeta')) continue;
      readable.push({ documentId: md.doc.id, name: md.doc.name, folderPath: folderPathOf(c.world, md.doc.folderId), status: md.doc.status as HeldItemOutput['status'], source: i.source, addedAt: i.addedAt });
    }
    const items = readable.slice(offset, offset + limit);
    const next = offset + limit < readable.length ? String(offset + limit) : null;
    return HttpResponse.json({ items, total: h.items.length, hidden: h.items.length - readable.length, nextCursor: next });
  }),
  http.post('*/api/v1/legal-holds/:id/reconcile', ({ request, params }) => {
    const c = holdCtx(request);
    if (c instanceof Response) return c;
    const h = c.st.holds.find((x) => x.id === params.id);
    if (!h) return notFound('Legal hold');
    if (h.status === 'active') materialise(c.world, h);
    refreshRecords(c.world);
    return HttpResponse.json({ queued: false, items: h.items.length });
  }),
];

/* ------------------------------------------------------------------ guards on the document routes */

const isRedaction = async (request: Request) => ((await request.json().catch(() => ({}))) as { type?: string }).type === 'redaction';

const guardHandlers: HttpHandler[] = [
  guarded('delete', '*/api/v1/documents/:id', 'delete', 'delete'),
  guarded('post', '*/api/v1/documents/:id/checkout', 'checkOut', 'content'),
  guarded('post', '*/api/v1/documents/:id/checkin', 'checkIn', 'content'),
  guarded('patch', '*/api/v1/documents/:id', 'editMetadata', 'metadata'),
  guarded('post', '*/api/v1/documents/:id/move', 'editMetadata', 'metadata'),
  guarded('put', '*/api/v1/documents/:id/metadata', 'editMetadata', 'metadata'),
  guarded('put', '*/api/v1/documents/:id/template', 'editMetadata', 'metadata'),
  guarded('put', '*/api/v1/documents/:id/tags', 'editMetadata', 'metadata'),
  guarded('post', '*/api/v1/documents/:id/links', 'editMetadata', 'metadata'),
  guarded('post', '*/api/v1/documents/:id/versions/:n/restore', 'restoreVersion', 'content'),
  guarded('post', '*/api/v1/documents/:id/versions/:n/redactions/apply', 'redact', 'content'),
  guarded('post', '*/api/v1/documents/:id/annotations', 'redact', 'content', isRedaction),
];

export const phase14Handlers: HttpHandler[] = [...guardHandlers, ...retentionHandlers, ...recordHandlers, ...holdHandlers];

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
