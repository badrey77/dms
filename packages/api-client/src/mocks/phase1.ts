import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  ActivityPage,
  CreateFolder,
  CreateIngestRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  DocumentVersionsPage,
  UpdateDocument,
  UpdateFolder,
} from '../generated/model';
import type { UserSummary } from '../generated/model';
import type { StageName } from '../phase1/types';
import type { Right } from '../phase2/types';
import { authed, currentUser, problem, storage, worldOf } from './common';
import type { MockUser } from './identity';
import { OWNER_RIGHTS, type MockFolderNode, type MockTenant } from './data';
import {
  addActivity,
  bumpDoc,
  createJob,
  etagOf,
  newId,
  recordView,
  rightsFor,
  tickJob,
  type MockDoc,
  type MockWorld,
} from './world';

/**
 * Phase 1 mock routes. Contract routes (folders POST/PATCH, documents, checkout/check-in, versions, activity)
 * follow `openapi.json`; uploads, ingest and content follow PIPE's DTOs (`packages/contracts/src/{content,ingest}`)
 * and the assumptions in docs/planning/phase1-interfaces.md. Presigned PUTs go to `<origin>/__mock-s3/<uploadId>`.
 */

function stageMs(): number {
  const v = storage().getItem('dms.mock.stageMs');
  if (v === null) return 700;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 700;
}

export function tickAll(world: MockWorld) {
  for (const mj of world.jobs.values()) {
    const submitter = world.dir.users.find((u) => u.user.id === mj.job.submittedBy)?.user ?? world.tenant.user;
    tickJob(world, mj, stageMs(), submitter, Date.now(), (storage().getItem('dms.mock.holdStage') as StageName | null) || null);
  }
}

function ifMatch(request: Request, rowVersion: number): Response | null {
  const header = request.headers.get('If-Match');
  if (!header) return problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required');
  if (header.trim() !== '*' && !header.split(',').some((h) => h.trim() === etagOf(rowVersion))) {
    return problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)', 'Someone else changed this item. Reload it and try again.');
  }
  return null;
}

function sameName(a: string, b: string) {
  return a.localeCompare(b, undefined, { sensitivity: 'base' }) === 0;
}

function nameTaken(world: MockWorld, folderId: string, name: string, exceptId?: string): boolean {
  const node = world.folders.get(folderId);
  if (node?.children.some((c) => c.id !== exceptId && sameName(c.name, name))) return true;
  return [...world.documents.values()].some(
    (md) => md.doc.folderId === folderId && md.doc.id !== exceptId && md.doc.status !== 'trashed' && sameName(md.doc.name, name),
  );
}

export type Ctx = { tenant: MockTenant; world: MockWorld; me: MockUser; user: UserSummary };
export type DocCtx = Ctx & { md: MockDoc; rights: Right[] };

export function ctx(request: Request): Ctx | Response {
  const r = authed(request);
  if ('error' in r) return r.error;
  const world = worldOf(r.tenant);
  tickAll(world);
  const me = currentUser(r.tenant);
  return { tenant: r.tenant, world, me, user: me.user };
}

export const notFoundDoc = () => problem(404, 'NOT_FOUND', 'Document not found', 'The document does not exist or you cannot see it.');
export const notFoundFolder = () => problem(404, 'NOT_FOUND', 'Folder not found', 'The folder does not exist or you cannot see it.');
export const aclDenied = () => problem(403, 'ACL_DENIED', 'Permission denied', 'You do not have permission to do this.');

/** Loads a document the caller can see (READ_META, else 404) and, when `required` is given, holds that right (else 403). */
export function docCtx(request: Request, id: unknown, required?: Right): DocCtx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  const md = c.world.documents.get(String(id));
  if (!md || md.doc.status === 'trashed') return notFoundDoc();
  const rights = rightsFor(c.world, c.me, 'document', md.doc.id);
  if (!rights.includes('readMeta')) return notFoundDoc();
  if (required && !rights.includes(required)) return aclDenied();
  return { ...c, md, rights };
}

/** Rights of the caller on a folder; null when it does not exist or is not visible (404). */
export function folderRights(c: Ctx, id: string): Right[] | null {
  if (!c.world.folders.get(id)) return null;
  const rights = rightsFor(c.world, c.me, 'folder', id);
  return rights.includes('readMeta') ? rights : null;
}

/** `Document` as CORE serves it (phase1-interfaces §2): + `rowVersion`, `failureReason`, the caller's `rights`. */
export const docBody = (md: MockDoc, rights: Right[]) => ({ ...md.doc, rights, rowVersion: md.rowVersion, failureReason: md.failureReason ?? null });
export const docResponse = (c: DocCtx, status = 200) => {
  const rights = rightsFor(c.world, c.me, 'document', c.md.doc.id);
  return HttpResponse.json(docBody(c.md, rights), { status, headers: { ETag: etagOf(c.md.rowVersion) } });
};

export function folderPlain(node: MockFolderNode, rights?: Right[]) {
  const { children: _c, ...folder } = node;
  return rights ? { ...folder, rights } : folder;
}

function pageSvg(title: string, pageNo: number, versionNo: number, size: string): string {
  const [w, h] = size === 'thumb' ? [198, 256] : size === 'zoom' ? [1700, 2200] : [850, 1100];
  const fs = Math.round(w / 18);
  const lines = Array.from({ length: 12 }, (_, i) => {
    const y = Math.round(h * (0.3 + i * 0.05));
    const lw = Math.round(w * (0.55 + ((i * 37) % 30) / 100));
    return `<rect x="${Math.round(w * 0.1)}" y="${y}" width="${lw}" height="${Math.max(2, Math.round(h / 160))}" fill="#d6d3cb"/>`;
  }).join('');
  const esc = title.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#ffffff"/><text x="${Math.round(w * 0.1)}" y="${Math.round(h * 0.14)}" font-family="sans-serif" font-size="${fs}" fill="#1d2430">${esc}</text><text x="${Math.round(w * 0.1)}" y="${Math.round(h * 0.2)}" font-family="sans-serif" font-size="${Math.round(fs * 0.7)}" fill="#596274">Page ${pageNo} · v${versionNo}</text>${lines}</svg>`;
}

function versionOf(md: MockDoc, request: Request) {
  const v = new URL(request.url).searchParams.get('version');
  if (!v) return md.doc.currentVersion ?? undefined;
  return md.versions.find((x) => x.versionNo === Number(v));
}

export const phase1Handlers: HttpHandler[] = [
  /* -------------------------------------------------------------- folders */
  http.post('*/api/v1/folders', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = (await request.json()) as CreateFolder;
    const name = (body.name ?? '').trim();
    const parent = c.world.folders.get(body.parentId);
    const parentRights = parent ? folderRights(c, parent.id) : null;
    if (!parent || !parentRights) return notFoundFolder();
    if (!parentRights.includes('create')) return aclDenied();
    if (!name) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.', { errors: [{ path: 'name', message: 'Required', code: 'too_small' }] });
    if (nameTaken(c.world, parent.id, name)) return problem(409, 'NAME_CONFLICT', 'An item with this name already exists');
    const now = new Date().toISOString();
    const node: MockFolderNode = {
      id: newId(c.world),
      name,
      parentId: parent.id,
      path: `${parent.path === '/' ? '' : parent.path}/${name}`,
      createdAt: now,
      rights: OWNER_RIGHTS,
      rowVersion: 1,
      children: [],
    };
    c.world.folders.set(node.id, node);
    c.world.folderVersions.set(node.id, 1);
    parent.children.push({ kind: 'folder', id: node.id, name, updatedAt: now, rights: OWNER_RIGHTS });
    return HttpResponse.json(folderPlain(node, folderRights(c, node.id) ?? []), { status: 201, headers: { ETag: etagOf(1), Location: `/api/v1/folders/${node.id}` } });
  }),

  http.patch('*/api/v1/folders/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const node = c.world.folders.get(String(params.id));
    const rights = node ? folderRights(c, node.id) : null;
    if (!node || !rights) return notFoundFolder();
    if (!rights.includes('editMeta')) return aclDenied();
    const version = c.world.folderVersions.get(node.id) ?? 1;
    const pre = ifMatch(request, version);
    if (pre) return pre;
    const patch = (await request.json()) as UpdateFolder;
    const name = patch.name === undefined ? node.name : patch.name.trim();
    if (!name || (patch.name === undefined && patch.ocrLanguage === undefined)) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.');
    if (patch.ocrLanguage !== undefined) node.ocrLanguage = patch.ocrLanguage;
    if (name !== node.name && node.parentId && nameTaken(c.world, node.parentId, name, node.id)) return problem(409, 'NAME_CONFLICT', 'An item with this name already exists');
    node.name = name;
    const now = new Date().toISOString();
    const parent = node.parentId ? c.world.folders.get(node.parentId) : undefined;
    if (parent) {
      node.path = `${parent.path === '/' ? '' : parent.path}/${name}`;
      const entry = parent.children.find((ch) => ch.id === node.id);
      if (entry) Object.assign(entry, { name, updatedAt: now });
    }
    c.world.folderVersions.set(node.id, version + 1);
    return HttpResponse.json(folderPlain(node, rights), { headers: { ETag: etagOf(version + 1) } });
  }),

  /* -------------------------------------------------------------- documents */
  http.get('*/api/v1/documents/:id', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    return docResponse(c);
  }),

  http.patch('*/api/v1/documents/:id', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const pre = ifMatch(request, c.md.rowVersion);
    if (pre) return pre;
    const name = ((await request.json()) as UpdateDocument).name?.trim();
    if (!name) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.');
    if (nameTaken(c.world, c.md.doc.folderId, name, c.md.doc.id)) return problem(409, 'NAME_CONFLICT', 'An item with this name already exists');
    const from = c.md.doc.name;
    c.md.doc.name = name;
    bumpDoc(c.md);
    addActivity(c.world, c.md, 'document.renamed', c.user, null, { from, to: name });
    return docResponse(c);
  }),

  http.post('*/api/v1/documents/:id/checkout', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, user } = c;
    if (md.doc.lock && md.doc.lock.lockedBy.id !== user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`, {
        lock: md.doc.lock,
      });
    }
    if (!c.rights.includes('editContent')) return aclDenied();
    if (!md.doc.lock) {
      const now = Date.now();
      md.doc.lock = { lockedBy: user, lockedAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 24 * 3600_000).toISOString() };
      bumpDoc(md);
      addActivity(c.world, md, 'document.checked_out', user, md.doc.currentVersion?.versionNo ?? null);
    }
    return HttpResponse.json(md.doc.lock);
  }),

  http.delete('*/api/v1/documents/:id/checkout', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, user } = c;
    if (md.doc.lock && md.doc.lock.lockedBy.id !== user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`);
    }
    if (md.doc.lock) {
      md.doc.lock = null;
      bumpDoc(md);
      addActivity(c.world, md, 'document.checkout_cancelled', user, md.doc.currentVersion?.versionNo ?? null);
    }
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/documents/:id/checkin', async ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, user, world } = c;
    if (!request.headers.get('Idempotency-Key')) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const key = `checkin:${request.headers.get('Idempotency-Key')}`;
    const replay = world.idempotency.get(key);
    if (replay) return HttpResponse.json(replay, { status: 202 });
    const pre = ifMatch(request, md.rowVersion);
    if (pre) return pre;
    if (!md.doc.lock || md.doc.lock.lockedBy.id !== user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is not checked out by you', md.doc.lock ? `Checked out by ${md.doc.lock.lockedBy.displayName}.` : 'Check the document out first.');
    }
    const body = (await request.json()) as { uploadId?: string; comment?: string };
    if (!body.uploadId) {
      md.doc.lock = null;
      bumpDoc(md);
      addActivity(world, md, 'document.checkout_cancelled', user, md.doc.currentVersion?.versionNo ?? null);
      return docResponse(c);
    }
    const up = world.uploads.get(body.uploadId);
    if (!up || up.upload.status !== 'uploaded') return problem(422, 'UPLOAD_NOT_COMPLETE', 'Upload not complete');
    up.upload.status = 'consumed';
    const mj = createJob(world, { upload: up.upload, targetDocumentId: md.doc.id, comment: body.comment, submittedBy: user, source: 'checkin' });
    const accepted = { ingestJobId: mj.job.id, location: `/api/v1/ingest/${mj.job.id}` };
    world.idempotency.set(key, accepted);
    return HttpResponse.json(accepted, { status: 202, headers: { Location: accepted.location } });
  }),

  http.get('*/api/v1/documents/:id/versions', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const page: DocumentVersionsPage = { items: [...c.md.versions].reverse(), nextCursor: null };
    return HttpResponse.json(page);
  }),

  http.get('*/api/v1/documents/:id/versions/:n', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const v = c.md.versions.find((x) => x.versionNo === Number(params.n));
    if (!v) return problem(404, 'NOT_FOUND', 'Version not found');
    return HttpResponse.json(v);
  }),

  http.get('*/api/v1/documents/:id/activity', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const items = c.md.activity.slice(offset, offset + limit);
    const page: ActivityPage = { items, nextCursor: offset + limit < c.md.activity.length ? String(offset + limit) : null };
    return HttpResponse.json(page);
  }),

  /* -------------------------------------------------------------- content read */
  http.get('*/api/v1/documents/:id/pages/:n', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const { md, user, world } = c;
    const v = versionOf(md, request);
    const n = Number(params.n);
    if (!v || !v.pageCount || n < 1 || n > v.pageCount) return problem(404, 'NOT_FOUND', 'Page not found');
    // View audit with dedupe (D-11): one "viewed" per user and version per minute; feeds "Recently viewed".
    // Thumbnails (rails, grids) are not views of the content (CORE `ContentReadService.page`).
    const size = new URL(request.url).searchParams.get('size') ?? 'view';
    if (size !== 'thumb') recordView(world, md, user, v.versionNo);
    return new HttpResponse(pageSvg(md.doc.name, n, v.versionNo, size), {
      headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=300' },
    });
  }),

  http.get('*/api/v1/documents/:id/thumbnail', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const v = versionOf(c.md, request);
    if (!v?.pageCount || c.md.doc.status !== 'active') return problem(404, 'NOT_FOUND', 'No thumbnail yet');
    return new HttpResponse(pageSvg(c.md.doc.name, 1, v.versionNo, 'thumb'), { headers: { 'Content-Type': 'image/svg+xml' } });
  }),

  http.get('*/api/v1/documents/:id/content', ({ request, params }) => {
    const attachment = new URL(request.url).searchParams.get('disposition') === 'attachment';
    const c = docCtx(request, params.id, attachment ? 'download' : 'readContent');
    if (c instanceof Response) return c;
    const v = versionOf(c.md, request);
    if (!v) return problem(404, 'NOT_FOUND', 'Version not found');
    addActivity(c.world, c.md, 'document.downloaded', c.user, v.versionNo);
    return new HttpResponse(pageSvg(c.md.doc.name, 1, v.versionNo, 'view'), {
      headers: { 'Content-Type': 'image/svg+xml', 'Content-Disposition': `attachment; filename="${encodeURIComponent(v.originalFilename ?? c.md.doc.name)}.svg"` },
    });
  }),

  /* -------------------------------------------------------------- uploads */
  http.post('*/api/v1/uploads', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const idem = request.headers.get('Idempotency-Key');
    if (!idem) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const replay = c.world.idempotency.get(`upload:${idem}`);
    if (replay) return HttpResponse.json(replay, { status: 201 });
    const body = (await request.json()) as CreateUploadRequest;
    const now = Date.now();
    const id = newId(c.world);
    const origin = new URL(request.url).origin;
    const res: CreateUploadResponse = {
      id,
      status: 'pending',
      filename: body.filename,
      size: body.size,
      contentType: body.contentType,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 24 * 3600_000).toISOString(),
      target: {
        kind: 'single',
        request: {
          method: 'PUT',
          url: `${origin}/__mock-s3/${id}`,
          headers: { 'Content-Type': body.contentType },
          expiresAt: new Date(now + 3600_000).toISOString(),
        },
      },
    };
    const { target: _t, ...upload } = res;
    c.world.uploads.set(id, { upload, received: false });
    c.world.idempotency.set(`upload:${idem}`, res);
    return HttpResponse.json(res, { status: 201 });
  }),

  http.put('*/__mock-s3/:id', ({ request, params }) => {
    const r = authed(request);
    if ('error' in r) return new HttpResponse(null, { status: 403 });
    const up = worldOf(r.tenant).uploads.get(String(params.id));
    if (!up) return new HttpResponse(null, { status: 404 });
    up.received = true;
    return new HttpResponse(null, { status: 200, headers: { ETag: `"${String(params.id).slice(-8)}"` } });
  }),

  http.post('*/api/v1/uploads/:id/complete', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const up = c.world.uploads.get(String(params.id));
    if (!up) return problem(404, 'UPLOAD_NOT_FOUND', 'Upload not found');
    if (!up.received) return problem(409, 'UPLOAD_NOT_COMPLETE', 'Upload not complete', 'The file was not received.');
    if (up.upload.status === 'pending') up.upload.status = 'uploaded';
    return HttpResponse.json(up.upload);
  }),

  http.get('*/api/v1/uploads/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const up = c.world.uploads.get(String(params.id));
    return up ? HttpResponse.json(up.upload) : problem(404, 'UPLOAD_NOT_FOUND', 'Upload not found');
  }),

  /* -------------------------------------------------------------- ingest */
  http.post('*/api/v1/ingest', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const idem = request.headers.get('Idempotency-Key');
    if (!idem) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const replayId = c.world.idempotency.get(`ingest:${idem}`) as string | undefined;
    const replay = replayId ? c.world.jobs.get(replayId) : undefined;
    if (replay) return HttpResponse.json(replay.job, { status: 202, headers: { Location: `/api/v1/ingest/${replay.job.id}` } });
    const body = (await request.json()) as CreateIngestRequest;
    if (!body.targetFolderId === !body.targetDocumentId) {
      return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Exactly one of targetFolderId or targetDocumentId is required.');
    }
    if (body.targetFolderId) {
      const rights = folderRights(c, body.targetFolderId);
      if (!rights) return notFoundFolder();
      if (!rights.includes('create')) return aclDenied();
    }
    const uploadId = body.uploadIds[0];
    const up = uploadId ? c.world.uploads.get(uploadId) : undefined;
    if (!up) return problem(404, 'UPLOAD_NOT_FOUND', 'Upload not found');
    if (up.upload.status !== 'uploaded') return problem(409, 'UPLOAD_NOT_COMPLETE', 'Upload not complete');
    up.upload.status = 'consumed';
    const mj = createJob(c.world, {
      upload: up.upload,
      targetFolderId: body.targetFolderId,
      targetDocumentId: body.targetDocumentId,
      comment: body.comment,
      submittedBy: c.user,
      source: 'upload',
    });
    c.world.idempotency.set(`ingest:${idem}`, mj.job.id);
    return HttpResponse.json(mj.job, { status: 202, headers: { Location: `/api/v1/ingest/${mj.job.id}` } });
  }),

  http.get('*/api/v1/ingest/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const mj = c.world.jobs.get(String(params.id));
    return mj && mj.job.submittedBy === c.user.id ? HttpResponse.json(mj.job) : problem(404, 'NOT_FOUND', 'Ingest job not found');
  }),
];
