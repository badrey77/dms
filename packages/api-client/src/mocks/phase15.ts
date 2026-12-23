import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  AuditEvent,
  DispositionBatchOutput,
  DispositionReasonOutput,
  DocumentActionsOutput,
  RetentionDueItemOutput,
  UserSummary,
} from '../generated/model';
import { problem } from './common';
import { permissionsOf } from './identity';
import { buildMockPdf } from './pdf';
import { addPeriod, resolve, startOf } from './phase14';
import { refreshRecords } from './phase14state';
import { ctx, docCtx, type Ctx } from './phase1';
import { dispOf, mockNow, pushAudit } from './phase15state';
import { etagOf, newId, type MockDispBatch, type MockWorld } from './world';

/**
 * Phase 15 mock endpoints (UI stream): retention due (S20), disposition batches (S21), the disposed-document stub with its certificate and the audit
 * explorer (A8). Contract: docs/planning/phase15-interfaces.md. Seed: `dms.mock.sample=phase15`. Execution advances one step per read of a batch:
 * approved -> executing -> done, so the UI sees the polling states.
 */

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const needs = (c: Ctx, permission: string) => !permissionsOf(c.world.dir, c.me).includes(permission);
const denied = () => problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'You do not have the permission for this.');
const notFound = (what: string) => problem(404, 'NOT_FOUND', `${what} not found`);

function guard(request: Request, ...permissions: string[]): Ctx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  return permissions.some((p) => !needs(c, p)) ? c : denied();
}

const CODE_CHARS = '7K3F9QHM2XPWZ4TN';
function batchCode(w: MockWorld): string {
  const n = dispOf(w).batches.length + 1;
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_CHARS[(n * 7 + i * 5 + 3) % CODE_CHARS.length];
  return `DB-${s}`;
}

const folderPath = (w: MockWorld, folderId: string) => w.folders.get(folderId)?.path ?? '';
const user = (c: Ctx): UserSummary => c.user;

/** The documents in an open batch, by id. */
function openBatchOf(w: MockWorld, documentId: string): MockDispBatch | undefined {
  return dispOf(w).batches.find((b) => ['pending_approval', 'approved', 'executing'].includes(b.batch.status) && b.items.some((i) => i.documentId === documentId && i.status === 'pending'));
}

function dueRows(c: Ctx): RetentionDueItemOutput[] {
  const w = c.world;
  const now = mockNow();
  const rows: RetentionDueItemOutput[] = [];
  for (const md of w.documents.values()) {
    if (md.doc.status !== 'active' && md.doc.status !== 'retained') continue;
    const r = resolve(w, md);
    if (!r || r.schedule.action !== 'destroy') continue;
    const start = startOf(w, md, r.schedule);
    if (!start) continue;
    const due = addPeriod(start, r.schedule.periodParts);
    if (Date.parse(due) > now) continue;
    const holds = md.doc.holds ?? [];
    const open = openBatchOf(w, md.doc.id);
    rows.push({
      documentId: md.doc.id,
      name: md.doc.name,
      folderPath: folderPath(w, md.doc.folderId),
      status: md.doc.status as RetentionDueItemOutput['status'],
      scheduleId: r.schedule.id,
      scheduleCode: r.schedule.code,
      scheduleName: r.schedule.name,
      trigger: r.schedule.trigger,
      action: r.schedule.action,
      approvalRequired: r.schedule.approvalRequired,
      startAt: start,
      dueAt: due,
      isRecord: md.doc.status === 'retained',
      held: holds.length > 0,
      holds,
      excluded: holds.length > 0 ? { code: 'LEGAL_HOLD_ACTIVE', holds } : null,
      batch: open ? { id: open.batch.id, code: open.batch.code, status: open.batch.status } : null,
    } as RetentionDueItemOutput);
  }
  return rows.sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : a.name.localeCompare(b.name)));
}

const totalsOf = (rows: RetentionDueItemOutput[]) => ({
  due: rows.length,
  held: rows.filter((r) => r.held).length,
  inBatch: rows.filter((r) => r.batch).length,
  eligible: rows.filter((r) => !r.held && !r.batch).length,
});

const countsOf = (items: MockDispBatch['items']) => ({
  pending: items.filter((i) => i.status === 'pending').length,
  done: items.filter((i) => i.status === 'done').length,
  skipped: items.filter((i) => i.status === 'skipped').length,
  failed: items.filter((i) => i.status === 'failed').length,
});

function logAdd(w: MockWorld, b: MockDispBatch, kind: string, actor: UserSummary | null, details: Record<string, unknown> | null = null, documentId: string | null = null) {
  b.log.push({ id: newId(w), at: iso(), kind, actor, details, documentId } as MockDispBatch['log'][number]);
}

const batchView = (b: MockDispBatch): DispositionBatchOutput => ({ ...b.batch, counts: countsOf(b.items), itemCount: b.items.length });

const DISPOSED_ACTIONS = (): DocumentActionsOutput => {
  const no = { allowed: false, reason: { code: 'DISPOSED' } } as const;
  return { delete: no, checkOut: no, checkIn: no, editContent: no, editMetadata: no, redact: no, restoreVersion: no } as unknown as DocumentActionsOutput;
};

/** Destroys a document: stub, status, audit. A held document is skipped (re-checked live). */
function execute(w: MockWorld, b: MockDispBatch) {
  const approver = b.batch.approvedBy as UserSummary | null;
  const st = dispOf(w);
  for (const item of b.items) {
    if (item.status !== 'pending') continue;
    const md = w.documents.get(item.documentId);
    if (!md) {
      item.status = 'skipped';
      item.reason = { code: 'DOCUMENT_GONE' };
      logAdd(w, b, 'item_skipped', approver, null, item.documentId);
      continue;
    }
    if ((md.doc.holds ?? []).length > 0) {
      item.status = 'skipped';
      item.reason = { code: 'LEGAL_HOLD_ACTIVE', holds: md.doc.holds };
      logAdd(w, b, 'item_skipped', approver, { code: 'LEGAL_HOLD_ACTIVE' }, item.documentId);
      continue;
    }
    const r = resolve(w, md);
    const when = iso(mockNow());
    st.stubs[md.doc.id] = {
      documentId: md.doc.id,
      name: md.doc.name,
      folderPath: folderPath(w, md.doc.folderId),
      templateName: md.doc.template?.name ?? null,
      scheduleCode: item.scheduleCode,
      scheduleName: r?.schedule.name ?? null,
      action: 'destroy',
      wasRecord: md.doc.status === 'retained',
      disposedAt: when,
      batch: { id: b.batch.id, code: b.batch.code },
      approvedBy: approver,
      versionCount: md.versions.length,
      pageCount: md.versions.reduce((n, v) => n + (v.pageCount ?? 0), 0),
      sizeBytes: md.sizeBytes ?? 0,
      certificateNo: `COD-${b.batch.code.slice(3)}-${String(b.items.indexOf(item) + 1).padStart(4, '0')}`,
      certificateUrl: `/api/v1/documents/${md.doc.id}/disposition-certificate`,
    } as never;
    md.doc.status = 'disposed' as typeof md.doc.status;
    md.doc.currentVersion = null as never;
    md.doc.actions = DISPOSED_ACTIONS();
    md.doc.holds = [];
    md.doc.legalHold = false;
    md.doc.isRecord = false;
    md.versions = [];
    item.status = 'done';
    item.executedAt = iso();
    item.certificate = true;
    logAdd(w, b, 'item_done', approver, null, item.documentId);
    pushAudit(w, { action: 'document.disposed', actor: approver, resourceType: 'document', resourceId: md.doc.id, documentId: md.doc.id, details: { batch: b.batch.code } });
  }
  const c = countsOf(b.items);
  b.batch.status = c.failed > 0 ? 'partially_failed' : 'done';
  b.batch.finishedAt = iso();
  logAdd(w, b, b.batch.status, approver);
  pushAudit(w, { action: `disposition_batch.${b.batch.status}`, actor: approver, resourceType: 'disposition_batch', resourceId: b.batch.id, details: { code: b.batch.code } });
  refreshRecords(w);
}

/** One step per read: approved -> executing -> done. */
function advance(w: MockWorld) {
  for (const b of dispOf(w).batches) {
    if (b.batch.status === 'approved') {
      b.batch.status = 'executing';
      b.batch.startedAt = iso();
      b.batch.rowVersion++;
      logAdd(w, b, 'executing', null);
    } else if (b.batch.status === 'executing') {
      execute(w, b);
      b.batch.rowVersion++;
    }
  }
}

function createBatch(c: Ctx, rows: RetentionDueItemOutput[], source: 'manual' | 'sweep'): MockDispBatch {
  const w = c.world;
  const needsApproval = rows.some((r) => r.approvalRequired);
  const id = newId(w);
  const b: MockDispBatch = {
    batch: {
      id,
      code: batchCode(w),
      status: needsApproval ? 'pending_approval' : 'approved',
      source,
      autoApproved: !needsApproval,
      itemCount: rows.length,
      counts: { pending: rows.length, done: 0, skipped: 0, failed: 0 },
      requestedBy: user(c),
      requestedAt: iso(),
      approvedBy: needsApproval ? null : null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      rejectReason: null,
      startedAt: null,
      finishedAt: null,
      rowVersion: 1,
    } as DispositionBatchOutput,
    items: rows.map((r) => ({
      id: newId(w),
      documentId: r.documentId,
      name: r.name,
      folderPath: r.folderPath,
      scheduleCode: r.scheduleCode,
      action: r.action,
      dueAt: r.dueAt,
      status: 'pending',
      reason: null,
      executedAt: null,
      certificate: false,
    })) as MockDispBatch['items'],
    log: [],
  };
  dispOf(w).batches.unshift(b);
  logAdd(w, b, 'created', user(c));
  pushAudit(w, { action: 'disposition_batch.created', actor: user(c), resourceType: 'disposition_batch', resourceId: id, details: { code: b.batch.code, items: rows.length } });
  if (!needsApproval) {
    b.batch.approvedBy = user(c) as never;
    b.batch.approvedAt = iso();
    logAdd(w, b, 'auto_approved', null);
  }
  return b;
}

const csvOf = (events: AuditEvent[]) =>
  '\uFEFF' +
  ['id,occurredAt,action,actorName,resourceType,resourceId,outcome']
    .concat(events.map((e) => [e.id, e.occurredAt, e.action, e.actor.displayName ?? '', e.resourceType, e.resourceId ?? '', e.outcome].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',')))
    .join('\r\n');

function auditFiltered(c: Ctx, url: URL): AuditEvent[] {
  const q = url.searchParams;
  const actor = q.get('actorId');
  const action = q.get('action');
  const rt = q.get('resourceType');
  const rid = q.get('resourceId');
  const from = q.get('from');
  const to = q.get('to');
  return dispOf(c.world).audit.filter(
    (e) =>
      (!actor || e.actor.id === actor) &&
      (!action || (action.endsWith('.') ? e.action.startsWith(action) : e.action === action)) &&
      (!rt || e.resourceType === rt) &&
      (!rid || e.resourceId === rid) &&
      (!from || e.occurredAt >= from) &&
      (!to || e.occurredAt <= to),
  );
}

const readCtx = (request: Request, p: string) => guard(request, p);

export const phase15Handlers: HttpHandler[] = [
  /* ------------------------------------------------------------ retention due */
  http.get('*/api/v1/retention/due', ({ request }) => {
    const c = readCtx(request, 'records.manage');
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const all = dueRows(c);
    const scheduleId = url.searchParams.get('scheduleId');
    const scoped = scheduleId ? all.filter((r) => r.scheduleId === scheduleId) : all;
    const state = url.searchParams.get('state') ?? 'all';
    const text = (url.searchParams.get('q') ?? '').toLowerCase();
    const rows = scoped.filter((r) => (state === 'held' ? r.held : state === 'eligible' ? !r.held && !r.batch : true) && (!text || r.name.toLowerCase().includes(text)));
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const page = rows.slice(offset, offset + limit);
    return HttpResponse.json({ items: page, nextCursor: offset + limit < rows.length ? String(offset + limit) : null, now: iso(mockNow()), totals: totalsOf(scoped) });
  }),
  http.post('*/api/v1/retention/sweep', async ({ request }) => {
    const c = readCtx(request, 'records.manage');
    if (c instanceof Response) return c;
    const body = (await request.json().catch(() => ({}))) as { dryRun?: boolean; createBatch?: boolean };
    const rows = dueRows(c);
    const eligible = rows.filter((r) => !r.held && !r.batch);
    let batch: MockDispBatch | null = null;
    if (!body.dryRun && body.createBatch && eligible.length > 0) batch = createBatch(c, eligible, 'sweep');
    return HttpResponse.json({
      dryRun: !!body.dryRun,
      now: iso(mockNow()),
      cap: 500,
      scanned: rows.length,
      eligible: eligible.length,
      held: rows.filter((r) => r.held).length,
      alreadyBatched: rows.filter((r) => r.batch).length,
      capped: false,
      excluded: rows.filter((r) => r.held).map((r) => ({ documentId: r.documentId, name: r.name, reason: r.excluded })),
      batchId: batch?.batch.id ?? null,
      batchCode: batch?.batch.code ?? null,
    });
  }),

  /* ------------------------------------------------------------ batches */
  http.get('*/api/v1/dispositions', ({ request }) => {
    const c = readCtx(request, 'records.manage');
    if (c instanceof Response) {
      const d = guard(request, 'records.dispose_approve');
      if (d instanceof Response) return d;
      advance(d.world);
      return HttpResponse.json({ items: dispOf(d.world).batches.map(batchView), nextCursor: null });
    }
    advance(c.world);
    const status = new URL(request.url).searchParams.get('status');
    const items = dispOf(c.world).batches.filter((b) => !status || b.batch.status === status).map(batchView);
    return HttpResponse.json({ items, nextCursor: null });
  }),
  http.post('*/api/v1/dispositions', async ({ request }) => {
    const c = readCtx(request, 'records.manage');
    if (c instanceof Response) return c;
    const body = (await request.json().catch(() => ({}))) as { documentIds?: string[]; all?: boolean; scheduleId?: string };
    const due = dueRows(c);
    const wanted = body.all ? due.filter((r) => !body.scheduleId || r.scheduleId === body.scheduleId) : (body.documentIds ?? []).map((id) => due.find((r) => r.documentId === id));
    if (!body.all && wanted.some((r) => !r) && (body.documentIds ?? []).some((id) => !c.world.documents.has(id))) return problem(400, 'VALIDATION_FAILED', 'Unknown document');
    const skipped: Array<{ documentId: string; name: string; reason: DispositionReasonOutput }> = [];
    const rows: RetentionDueItemOutput[] = [];
    if (body.all) {
      for (const r of wanted as RetentionDueItemOutput[]) {
        if (r.held) skipped.push({ documentId: r.documentId, name: r.name, reason: r.excluded as DispositionReasonOutput });
        else if (r.batch) skipped.push({ documentId: r.documentId, name: r.name, reason: { code: 'IN_BATCH', batch: { id: r.batch.id, code: r.batch.code } } });
        else rows.push(r);
      }
    } else {
      (body.documentIds ?? []).forEach((id, i) => {
        const r = wanted[i] as RetentionDueItemOutput | undefined;
        const md = c.world.documents.get(id);
        if (!r) skipped.push({ documentId: id, name: md?.doc.name ?? id, reason: { code: 'NOT_DUE' } });
        else if (r.held) skipped.push({ documentId: id, name: r.name, reason: r.excluded as DispositionReasonOutput });
        else if (r.batch) skipped.push({ documentId: id, name: r.name, reason: { code: 'IN_BATCH', batch: { id: r.batch.id, code: r.batch.code } } });
        else rows.push(r);
      });
    }
    if (rows.length === 0) return problem(422, 'RECORD_RULE_FAILED', 'Nothing eligible', 'None of the documents can be proposed for disposition.', { skipped });
    const b = createBatch(c, rows, 'manual');
    return HttpResponse.json({ ...batchView(b), skipped }, { status: 201, headers: { ETag: etagOf(b.batch.rowVersion) } });
  }),
  http.get('*/api/v1/dispositions/:id', ({ request, params }) => {
    const c = guard(request, 'records.manage', 'records.dispose_approve');
    if (c instanceof Response) return c;
    advance(c.world);
    const b = dispOf(c.world).batches.find((x) => x.batch.id === params.id);
    if (!b) return notFound('Batch');
    return HttpResponse.json({ ...batchView(b), items: b.items.slice(0, 200), itemsNextCursor: null, log: b.log }, { headers: { ETag: etagOf(b.batch.rowVersion) } });
  }),
  http.get('*/api/v1/dispositions/:id/items', ({ request, params }) => {
    const c = guard(request, 'records.manage', 'records.dispose_approve');
    if (c instanceof Response) return c;
    const b = dispOf(c.world).batches.find((x) => x.batch.id === params.id);
    if (!b) return notFound('Batch');
    return HttpResponse.json({ items: b.items, nextCursor: null });
  }),
  http.post('*/api/v1/dispositions/:id/approve', async ({ request, params }) => {
    const c = guard(request, 'records.dispose_approve');
    if (c instanceof Response) return c;
    const b = dispOf(c.world).batches.find((x) => x.batch.id === params.id);
    if (!b) return notFound('Batch');
    if (b.batch.status !== 'pending_approval') return problem(409, 'INVALID_TRANSITION', 'The batch is not pending approval');
    const body = (await request.json().catch(() => ({}))) as { confirm?: string };
    const typed = (body.confirm ?? '').trim().toLowerCase();
    if (typed !== b.batch.code.toLowerCase() && typed !== b.batch.id.toLowerCase()) return problem(422, 'CONFIRMATION_MISMATCH', 'Confirmation does not match', 'Type the batch code to confirm.');
    b.batch.status = 'approved';
    b.batch.approvedBy = user(c) as never;
    b.batch.approvedAt = iso();
    b.batch.rowVersion++;
    logAdd(c.world, b, 'approved', user(c));
    pushAudit(c.world, { action: 'disposition_batch.approved', actor: user(c), resourceType: 'disposition_batch', resourceId: b.batch.id, details: { code: b.batch.code } });
    return HttpResponse.json(batchView(b), { headers: { ETag: etagOf(b.batch.rowVersion) } });
  }),
  http.post('*/api/v1/dispositions/:id/reject', async ({ request, params }) => {
    const c = guard(request, 'records.dispose_approve');
    if (c instanceof Response) return c;
    const b = dispOf(c.world).batches.find((x) => x.batch.id === params.id);
    if (!b) return notFound('Batch');
    if (b.batch.status !== 'pending_approval') return problem(409, 'INVALID_TRANSITION', 'The batch is not pending approval');
    const body = (await request.json().catch(() => ({}))) as { reason?: string };
    if (!body.reason?.trim()) return problem(400, 'VALIDATION_FAILED', 'A reason is required');
    b.batch.status = 'rejected';
    b.batch.rejectedBy = user(c) as never;
    b.batch.rejectedAt = iso();
    b.batch.rejectReason = body.reason.trim();
    b.batch.rowVersion++;
    logAdd(c.world, b, 'rejected', user(c), { reason: body.reason.trim() });
    pushAudit(c.world, { action: 'disposition_batch.rejected', actor: user(c), resourceType: 'disposition_batch', resourceId: b.batch.id, details: { code: b.batch.code } });
    return HttpResponse.json(batchView(b), { headers: { ETag: etagOf(b.batch.rowVersion) } });
  }),

  /* ------------------------------------------------------------ disposed documents */
  http.get('*/api/v1/documents/:id', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response || c.md.doc.status !== 'disposed') return undefined;
    return HttpResponse.json({ ...c.md.doc, rights: ['readMeta'], rowVersion: c.md.rowVersion, failureReason: null }, { headers: { ETag: etagOf(c.md.rowVersion) } });
  }),
  http.get('*/api/v1/documents/:id/disposition', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const stub = dispOf(c.world).stubs[c.md.doc.id];
    return stub ? HttpResponse.json(stub) : notFound('Disposition');
  }),
  http.get('*/api/v1/documents/:id/disposition-certificate', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const stub = dispOf(c.world).stubs[c.md.doc.id];
    if (!stub) return notFound('Disposition');
    const lines = [
      { text: 'CERTIFICATE OF DESTRUCTION', size: 18 },
      { text: stub.certificateNo, size: 12 },
      { text: `Document: ${stub.name}`, size: 12 },
      { text: `Schedule: ${stub.scheduleCode}`, size: 12 },
      { text: `Batch: ${stub.batch.code}`, size: 12 },
      { text: `Destroyed: ${stub.disposedAt}`, size: 12 },
    ];
    const pdf = buildMockPdf([lines]);
    pushAudit(c.world, { action: 'document.disposition_certificate_downloaded', actor: c.user, resourceType: 'document', resourceId: c.md.doc.id, documentId: c.md.doc.id });
    return new HttpResponse(pdf as unknown as BodyInit, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${stub.certificateNo}.pdf"` } });
  }),
  ...['content', 'pages/:n', 'text', 'thumbnail'].map((tail) =>
    http.get(`*/api/v1/documents/:id/${tail}`, ({ request, params }) => {
      const c = docCtx(request, params.id);
      if (c instanceof Response || c.md.doc.status !== 'disposed') return undefined;
      return problem(410, 'DISPOSED', 'Content destroyed', 'Disposed: content destroyed');
    }),
  ),

  /* ------------------------------------------------------------ audit explorer */
  http.get('*/api/v1/audit', ({ request }) => {
    const c = readCtx(request, 'audit.read');
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const rows = auditFiltered(c, url);
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    return HttpResponse.json({ items: rows.slice(offset, offset + limit), nextCursor: offset + limit < rows.length ? String(offset + limit) : null });
  }),
  http.get('*/api/v1/audit/export', ({ request }) => {
    const c = readCtx(request, 'audit.export');
    if (c instanceof Response) return c;
    const rows = auditFiltered(c, new URL(request.url));
    const id = newId(c.world);
    const out = {
      id,
      status: 'queued',
      rowCount: null,
      truncated: false,
      error: null,
      createdAt: iso(),
      finishedAt: null,
      expiresAt: iso(Date.now() + 86_400_000),
      statusUrl: `/api/v1/audit/exports/${id}`,
      downloadUrl: null,
      filters: {},
    };
    dispOf(c.world).exports[id] = { out: out as never, polls: 0, csv: csvOf(rows) };
    pushAudit(c.world, { action: 'audit.export_requested', actor: user(c), resourceType: 'audit_export', resourceId: id, details: { rows: rows.length } });
    return HttpResponse.json(out, { status: 202 });
  }),
  http.get('*/api/v1/audit/exports/:id', ({ request, params }) => {
    const c = readCtx(request, 'audit.export');
    if (c instanceof Response) return c;
    const e = dispOf(c.world).exports[String(params.id)];
    if (!e) return notFound('Export');
    e.polls++;
    if (e.polls === 1) e.out.status = 'running';
    else {
      e.out.status = 'done';
      e.out.rowCount = Math.max(0, e.csv.split('\r\n').length - 1);
      e.out.finishedAt = iso();
      e.out.downloadUrl = `/api/v1/audit/exports/${e.out.id}/download`;
    }
    return HttpResponse.json(e.out);
  }),
  http.get('*/api/v1/audit/exports/:id/download', ({ request, params }) => {
    const c = readCtx(request, 'audit.export');
    if (c instanceof Response) return c;
    const e = dispOf(c.world).exports[String(params.id)];
    if (!e) return notFound('Export');
    if (e.out.status !== 'done') return problem(409, 'CONFLICT', 'The export is not ready');
    return new HttpResponse(e.csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="audit-${e.out.id.slice(-6)}.csv"` } });
  }),
  http.get('*/api/v1/audit/verify', ({ request }) => {
    const c = readCtx(request, 'audit.read');
    if (c instanceof Response) return c;
    const n = dispOf(c.world).audit.length;
    return HttpResponse.json({ ok: true, sealed: n, unsealed: 0, headSeq: n, headHash: 'a3f1c0de'.repeat(8), mismatch: null, checked: n, firstBadSeq: null });
  }),
];

