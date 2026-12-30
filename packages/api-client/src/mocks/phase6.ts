import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  Annotation,
  AnnotationGeometry,
  AnnotationType,
  Operation,
  OperationItem,
  Stamp,
  VersionMetadata,
} from '../generated/model';
import type { Right } from '../phase2/types';
import { permissionsOf } from './identity';
import { problem, storage } from './common';
import { ctx, docCtx, folderRights, notFoundFolder, type Ctx, type DocCtx } from './phase1';
import { metadataBody } from './phase4';
import { addActivity, bumpDoc, etagOf, newId, rightsFor, type MockOperation, type MockWorld } from './world';

/**
 * Phase 6 mock routes (docs/planning/phase6-interfaces.md): annotations (create / list / patch / delete, the D-19
 * geometry rules, `canEdit`, `VERSION_NOT_CURRENT`, redactions need REDACT and are stored pending), the stamp
 * catalogue, bulk operations (`POST /operations` answers 202, then the poller sees `running`, then the end state, one
 * failure per checked-out or held document) and metadata as of a version. Registered first.
 */

const iso = () => new Date().toISOString();
const conflict = (code: string, title: string, detail?: string) => problem(409, code, title, detail);
const badRequest = (path: string, message: string) =>
  problem(400, 'VALIDATION_FAILED', 'The request is invalid', message, { errors: [{ path, message }] });

export const MOCK_STAMPS: Array<Pick<Stamp, 'label' | 'color'>> = [
  { label: 'APPROVED', color: '#1f8a4c' },
  { label: 'REJECTED', color: '#c0392b' },
  { label: 'PAID', color: '#2563eb' },
  { label: 'CONFIDENTIAL', color: '#b45309' },
];

export function mockStamps(world: MockWorld): Stamp[] {
  world.stamps ??= MOCK_STAMPS.map((s, i) => ({
    id: `00000000-0000-7000-8000-0000000057${String(i).padStart(2, '0')}`,
    label: s.label,
    color: s.color,
    sortOrder: i,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    rowVersion: 1,
  }));
  return world.stamps;
}

const REASONS = ['pii', 'financial', 'health', 'legal', 'confidential', 'other'];
const TYPES: AnnotationType[] = ['highlight', 'note', 'stamp', 'rectangle', 'redaction'];

export function annotationsOf(world: MockWorld): Map<string, Annotation> {
  return (world.annotations ??= new Map());
}

function canEditAnnotation(c: Ctx, rights: Right[], a: Annotation, isCurrent: boolean): boolean {
  if (!isCurrent || a.status === 'applied') return false;
  const needed: Right = a.type === 'redaction' ? 'redact' : 'annotate';
  return rights.includes(needed) && (a.author?.id === c.user.id || rights.includes('manageAcl'));
}

const view = (c: Ctx, rights: Right[], a: Annotation, isCurrent: boolean): Annotation => ({ ...a, canEdit: canEditAnnotation(c, rights, a, isCurrent) });

function validGeometry(g: AnnotationGeometry | undefined, pageCount: number): string | null {
  if (!g || typeof g !== 'object') return 'geometry is required';
  const { page, x, y, w, h } = g;
  if (![page, x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) return 'geometry needs page, x, y, w and h';
  if (!Number.isInteger(page) || page < 1 || page > pageCount) return 'page is outside the version';
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0000001 || y + h > 1.0000001) return 'the box must lie inside the page';
  return null;
}

function payloadFor(type: AnnotationType, raw: Record<string, unknown> | undefined, world: MockWorld): Record<string, unknown> | string {
  const p = raw ?? {};
  switch (type) {
    case 'highlight':
      return typeof p.text === 'string' ? { text: p.text.slice(0, 5000) } : {};
    case 'note':
      if (typeof p.text !== 'string' || p.text.trim() === '' || p.text.length > 5000) return 'note text must be 1-5000 characters';
      return { text: p.text };
    case 'stamp': {
      const s = mockStamps(world).find((x) => x.id === p.stampId);
      return s ? { stampId: s.id, label: s.label, color: s.color } : 'unknown stamp';
    }
    case 'redaction':
      if (typeof p.reasonCode !== 'string' || !REASONS.includes(p.reasonCode)) return 'unknown reason code';
      return { reasonCode: p.reasonCode, ...(typeof p.comment === 'string' && p.comment ? { comment: p.comment } : {}) };
    default:
      return {};
  }
}

function preconditions(request: Request, rowVersion: number): Response | null {
  const header = request.headers.get('If-Match');
  if (!header) return problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required');
  if (header.trim() !== '*' && !header.split(',').some((h) => h.trim() === etagOf(rowVersion))) {
    return problem(412, 'VERSION_CONFLICT', 'The annotation changed (ETag mismatch)');
  }
  return null;
}

const notFoundAnnotation = () => problem(404, 'NOT_FOUND', 'Annotation not found');
const aclDenied = () => problem(403, 'ACL_DENIED', 'Permission denied', 'You do not have permission to do this.');

/* ------------------------------------------------------------------ operations */

/** `documents.purge` (tenant administrators): permanent deletion of trashed documents. */
const mayPurge = (c: Ctx) => permissionsOf(c.world.dir, c.me).includes('documents.purge');
const forbiddenPurge = () => problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'Needs documents.purge.', { permission: 'documents.purge' });

/** Destroys a trashed document: not a record, not held. Returns the failure or null. */
function purgeMock(c: Ctx, documentId: string): { status: number; code: string; message: string } | null {
  const md = c.world.documents.get(documentId);
  if (!md) return { status: 404, code: 'NOT_FOUND', message: 'Document not found' };
  if (md.doc.status !== 'trashed') return { status: 409, code: 'INVALID_TRANSITION', message: 'Only a document in the trash can be deleted permanently' };
  if (md.doc.legalHold) return { status: 409, code: 'LEGAL_HOLD_ACTIVE', message: 'A legal hold is active on this document' };
  if (md.doc.isRecord) return { status: 409, code: 'RECORD_FROZEN', message: 'Record: content frozen' };
  c.world.documents.delete(documentId);
  return null;
}

/** Applies the item as the requester would (the single route's rules); returns the failure or null. */
function applyItem(c: Ctx, op: MockOperation, documentId: string): { code: string; message: string } | null {
  if (op.type === 'purge') {
    const failed = purgeMock(c, documentId);
    return failed && { code: failed.code, message: failed.message };
  }
  const md = c.world.documents.get(documentId);
  const rights = md && md.doc.status !== 'trashed' ? rightsFor(c.world, c.me, 'document', documentId) : [];
  if (!md || !rights.includes('readMeta')) return { code: 'NOT_FOUND', message: 'The document does not exist or you cannot see it.' };
  const needed: Right = op.type === 'move' ? 'editMeta' : 'delete';
  if (!rights.includes(needed)) return { code: 'ACL_DENIED', message: 'You do not have permission to do this.' };
  if (md.doc.lock && md.doc.lock.lockedBy.id !== c.user.id) return { code: 'DOCUMENT_LOCKED', message: `Checked out by ${md.doc.lock.lockedBy.displayName}.` };
  const blocked = md.doc.actions[op.type === 'move' ? 'editMetadata' : 'delete'].reason;
  if (blocked?.code === 'LEGAL_HOLD_ACTIVE') return { code: 'LEGAL_HOLD_ACTIVE', message: `Under legal hold: ${blocked.holds.map((h) => h.name).join(', ')}` };
  if (blocked?.code === 'RECORD_FROZEN') return { code: 'RECORD_FROZEN', message: 'Record: content frozen' };
  if (op.type === 'move') {
    const target = op.targetFolderId ? c.world.folders.get(op.targetFolderId) : null;
    if (!target) return { code: 'NOT_FOUND', message: 'The target folder does not exist.' };
    const from = c.world.folders.get(md.doc.folderId);
    md.doc.folderId = target.id;
    bumpDoc(md);
    addActivity(c.world, md, 'document.moved', c.user, null, { name: md.doc.name, from: from?.id ?? null, to: target.id, toName: target.name });
  } else {
    md.trash = { at: iso(), by: c.user, previousStatus: md.doc.status };
    md.doc.status = 'trashed';
    md.doc.lock = null;
    bumpDoc(md);
    addActivity(c.world, md, 'document.trashed', c.user, null);
  }
  return null;
}

function operationBody(op: MockOperation): Operation {
  const items: OperationItem[] = op.items.map((i) => ({ documentId: i.documentId, status: i.status, errorCode: i.errorCode, message: i.message }));
  const done = items.filter((i) => i.status === 'done').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  return {
    id: op.id,
    type: op.type,
    status: op.status,
    targetFolderId: op.targetFolderId,
    counts: { total: items.length, done, failed, pending: items.length - done - failed },
    items,
    createdAt: op.createdAt,
    startedAt: op.startedAt,
    finishedAt: op.finishedAt,
  };
}

/** Moves the operation forward: the first poll sees it running with the first half done, the second sees the end. */
function advance(c: Ctx, op: MockOperation) {
  if (op.status === 'done' || op.status === 'partial' || op.status === 'failed') return;
  op.polls++;
  op.startedAt ??= iso();
  const limit = op.polls === 1 ? Math.max(1, Math.floor(op.items.length / 2)) : op.items.length;
  for (const item of op.items.slice(0, limit)) {
    if (item.status !== 'pending') continue;
    const fail = applyItem(c, op, item.documentId);
    item.status = fail ? 'failed' : 'done';
    item.errorCode = fail?.code ?? null;
    item.message = fail?.message ?? null;
  }
  if (op.items.every((i) => i.status !== 'pending')) {
    const failed = op.items.filter((i) => i.status === 'failed').length;
    op.status = failed === 0 ? 'done' : failed === op.items.length ? 'failed' : 'partial';
    op.finishedAt = iso();
  } else op.status = 'running';
}

/* ------------------------------------------------------------------ handlers */

function annotationCtx(request: Request, id: unknown, required: Right): DocCtx | Response {
  return docCtx(request, id, required);
}

export const phase6Handlers: HttpHandler[] = [
  http.get('*/api/v1/stamps', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    return HttpResponse.json({ items: mockStamps(c.world) });
  }),

  http.get('*/api/v1/documents/:id/annotations', ({ request, params }) => {
    const c = annotationCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const current = c.md.doc.currentVersion?.versionNo ?? 1;
    const url = new URL(request.url);
    const versionNo = Number(url.searchParams.get('version')) || current;
    if (!c.md.versions.some((v) => v.versionNo === versionNo)) return problem(404, 'NOT_FOUND', 'Version not found');
    const types = url.searchParams.get('type')?.split(',').filter(Boolean);
    const page = Number(url.searchParams.get('page')) || null;
    const items = [...annotationsOf(c.world).values()]
      .filter((a) => a.documentId === c.md.doc.id && a.versionNo === versionNo && (!types || types.includes(a.type)) && (!page || a.page === page))
      .sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt))
      .map((a) => view(c, c.rights, a, versionNo === current));
    return HttpResponse.json({ versionNo, isCurrent: versionNo === current, items });
  }),

  http.post('*/api/v1/documents/:id/annotations', async ({ request, params }) => {
    const c = annotationCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const current = c.md.doc.currentVersion;
    const versionNo = Number(new URL(request.url).searchParams.get('version')) || current?.versionNo || 1;
    let body: { type?: AnnotationType; geometry?: AnnotationGeometry; color?: string; payload?: Record<string, unknown> };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return badRequest('body', 'Send a JSON body');
    }
    if (!body.type || !TYPES.includes(body.type)) return badRequest('type', 'Unknown annotation type');
    if (!c.rights.includes(body.type === 'redaction' ? 'redact' : 'annotate')) return aclDenied();
    if (versionNo !== current?.versionNo) return conflict('VERSION_NOT_CURRENT', 'Not the current version', 'Annotations can only be added to the current version.');
    const geometryError = validGeometry(body.geometry, current?.pageCount ?? 1);
    if (geometryError) return badRequest('geometry', geometryError);
    if (body.geometry!.rects && body.type !== 'highlight') return badRequest('geometry.rects', 'rects are only for highlights');
    const payload = payloadFor(body.type, body.payload, c.world);
    if (typeof payload === 'string') return badRequest('payload', payload);
    const now = iso();
    const a: Annotation = {
      id: newId(c.world),
      documentId: c.md.doc.id,
      versionNo,
      page: body.geometry!.page,
      type: body.type,
      status: body.type === 'redaction' ? 'pending' : 'active',
      geometry: body.geometry!,
      payload: payload as Annotation['payload'],
      color: body.color ?? null,
      author: { id: c.user.id, displayName: c.user.displayName, email: c.user.email },
      canEdit: true,
      createdAt: now,
      updatedAt: now,
      rowVersion: 1,
    };
    annotationsOf(c.world).set(a.id, a);
    addActivity(c.world, c.md, 'annotation.created', c.user, versionNo, { type: a.type });
    return HttpResponse.json(view(c, c.rights, a, true), { status: 201, headers: { ETag: etagOf(1) } });
  }),

  http.get('*/api/v1/documents/:id/annotations/:aid', ({ request, params }) => {
    const c = annotationCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const a = annotationsOf(c.world).get(String(params.aid));
    if (!a || a.documentId !== c.md.doc.id) return notFoundAnnotation();
    return HttpResponse.json(view(c, c.rights, a, a.versionNo === c.md.doc.currentVersion?.versionNo), { headers: { ETag: etagOf(a.rowVersion) } });
  }),

  http.patch('*/api/v1/documents/:id/annotations/:aid', async ({ request, params }) => {
    const c = annotationCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const a = annotationsOf(c.world).get(String(params.aid));
    if (!a || a.documentId !== c.md.doc.id) return notFoundAnnotation();
    const isCurrent = a.versionNo === c.md.doc.currentVersion?.versionNo;
    if (!isCurrent) return conflict('VERSION_NOT_CURRENT', 'Not the current version');
    if (!canEditAnnotation(c, c.rights, a, true)) return aclDenied();
    const pre = preconditions(request, a.rowVersion);
    if (pre) return pre;
    const body = (await request.json()) as { geometry?: AnnotationGeometry; color?: string | null; payload?: Record<string, unknown> };
    if (body.geometry) {
      const err = validGeometry(body.geometry, c.md.doc.currentVersion?.pageCount ?? 1);
      if (err) return badRequest('geometry', err);
      a.geometry = body.geometry;
      a.page = body.geometry.page;
    }
    if ('color' in body) a.color = body.color ?? null;
    if (body.payload) {
      const merged = payloadFor(a.type, a.type === 'stamp' ? { stampId: (a.payload as { stampId: string }).stampId, ...body.payload } : { ...a.payload, ...body.payload }, c.world);
      if (typeof merged === 'string') return badRequest('payload', merged);
      a.payload = merged as Annotation['payload'];
    }
    a.rowVersion++;
    a.updatedAt = iso();
    return HttpResponse.json(view(c, c.rights, a, true), { headers: { ETag: etagOf(a.rowVersion) } });
  }),

  http.delete('*/api/v1/documents/:id/annotations/:aid', ({ request, params }) => {
    const c = annotationCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const a = annotationsOf(c.world).get(String(params.aid));
    if (!a || a.documentId !== c.md.doc.id) return notFoundAnnotation();
    if (a.versionNo !== c.md.doc.currentVersion?.versionNo) return conflict('VERSION_NOT_CURRENT', 'Not the current version');
    if (!canEditAnnotation(c, c.rights, a, true)) return aclDenied();
    annotationsOf(c.world).delete(a.id);
    return new HttpResponse(null, { status: 204 });
  }),

  /* -------------------------------------------------------------- metadata as of a version */
  http.get('*/api/v1/documents/:id/versions/:n/metadata', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readMeta');
    if (c instanceof Response) return c;
    const n = Number(params.n);
    const version = c.md.versions.find((v) => v.versionNo === n);
    if (!version) return problem(404, 'NOT_FOUND', 'Version not found');
    const body = metadataBody(c.world, c.md.doc.id);
    const current = c.md.doc.currentVersion?.versionNo ?? n;
    // Older versions: the amount was lower and the "paid" tag came later (what the audit trail would undo).
    const values = { ...body.values };
    if (n < current && values.amount && typeof values.amount === 'object' && 'amount' in values.amount) {
      values.amount = { ...values.amount, amount: Math.round(Number(values.amount.amount) * 0.83) };
    }
    const result: VersionMetadata = {
      ...body,
      values,
      tags: n < current ? body.tags.filter((t) => t.name !== 'paid') : body.tags,
      versionNo: n,
      asOf: version.createdAt,
      reconstructed: true,
      fieldLabels: Object.fromEntries(
        Object.keys(values).map((k) => [
          k,
          (body.template ? c.world.templates?.get(body.template.id)?.fields.find((f) => f.key === k)?.label : undefined) ?? k,
        ]),
      ),
    };
    return HttpResponse.json(result);
  }),

  /* -------------------------------------------------------------- permanent deletion */
  http.post('*/api/v1/documents/:id/purge', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!mayPurge(c)) return forbiddenPurge();
    const id = String(params.id);
    const md = c.world.documents.get(id);
    const { confirmName } = (await request.json()) as { confirmName?: string };
    // Tests: the next purge is refused with this code (a hold placed, or a rename made, since the page was loaded).
    const refused = storage().getItem('dms.mock.purgeRefusal');
    if (refused) {
      storage().removeItem('dms.mock.purgeRefusal');
      return problem(refused === 'CONFIRMATION_MISMATCH' ? 422 : 409, refused as 'LEGAL_HOLD_ACTIVE', 'Refused');
    }
    if (md?.doc.status === 'trashed' && !md.doc.legalHold && !md.doc.isRecord && confirmName !== md.doc.name) {
      return problem(422, 'CONFIRMATION_MISMATCH', 'The confirmation does not match', 'Type the name of the document exactly.');
    }
    const failed = purgeMock(c, id);
    return failed ? problem(failed.status, failed.code, failed.message) : new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/trash/purge', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!mayPurge(c)) return forbiddenPurge();
    const body = (await request.json()) as { confirm?: string; olderThanDays?: number };
    if (body.confirm !== 'EMPTY TRASH') return problem(422, 'CONFIRMATION_MISMATCH', 'The confirmation does not match');
    const before = Date.now() - (body.olderThanDays ?? 0) * 86_400_000;
    const items = [...c.world.documents.values()]
      .filter((md) => md.doc.status === 'trashed' && Date.parse(md.trash?.at ?? md.doc.updatedAt) <= before)
      .map((md) => ({ documentId: md.doc.id, status: 'pending' as const, errorCode: null, message: null }));
    const op: MockOperation = { id: newId(c.world), type: 'purge', status: items.length ? 'queued' : 'done', targetFolderId: null, requesterId: c.user.id, items, polls: 0, createdAt: iso(), startedAt: null, finishedAt: null };
    (c.world.operations ??= new Map()).set(op.id, op);
    return HttpResponse.json({ id: op.id, status: 'queued' }, { status: 202, headers: { Location: `/api/v1/operations/${op.id}` } });
  }),

  /* -------------------------------------------------------------- bulk operations */
  http.post('*/api/v1/operations', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = (await request.json()) as { type?: 'move' | 'trash'; documentIds?: string[]; targetFolderId?: string };
    if (body.type !== 'move' && body.type !== 'trash') return badRequest('type', 'type must be move or trash');
    const ids = [...new Set(body.documentIds ?? [])];
    if (ids.length < 1 || ids.length > 500) return badRequest('documentIds', 'Send 1 to 500 document ids');
    if (body.type === 'move') {
      if (!body.targetFolderId) return badRequest('targetFolderId', 'targetFolderId is required to move');
      if (!c.world.folders.get(body.targetFolderId) || !folderRights(c, body.targetFolderId)) return notFoundFolder();
    } else if (body.targetFolderId) return badRequest('targetFolderId', 'targetFolderId is only for move');
    const op: MockOperation = {
      id: newId(c.world),
      type: body.type,
      status: 'queued',
      targetFolderId: body.targetFolderId ?? null,
      requesterId: c.user.id,
      items: ids.map((documentId) => ({ documentId, status: 'pending', errorCode: null, message: null })),
      polls: 0,
      createdAt: iso(),
      startedAt: null,
      finishedAt: null,
    };
    (c.world.operations ??= new Map()).set(op.id, op);
    return HttpResponse.json({ id: op.id, status: 'queued' }, { status: 202, headers: { Location: `/api/v1/operations/${op.id}` } });
  }),

  http.get('*/api/v1/operations/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const op = c.world.operations?.get(String(params.id));
    if (!op || op.requesterId !== c.user.id) return problem(404, 'NOT_FOUND', 'Operation not found');
    advance(c, op);
    return HttpResponse.json(operationBody(op));
  }),
];

