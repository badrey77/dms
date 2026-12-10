import { http, HttpResponse, type HttpHandler } from 'msw';
import type { ActivityPage, CreateFolder, DocumentVersionsPage, UpdateDocument, UpdateFolder } from '../generated/model';
import type { CreateIngestRequest, CreateUploadRequest, CreateUploadResponse } from '../phase1/types';
import { authed, problem, storage, worldOf } from './common';
import { OWNER_RIGHTS, type MockFolderNode, type MockTenant } from './data';
import {
  addActivity,
  bumpDoc,
  createJob,
  etagOf,
  newId,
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

function tickAll(world: MockWorld) {
  for (const mj of world.jobs.values()) tickJob(world, mj, stageMs(), world.tenant.user);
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

type Ctx = { tenant: MockTenant; world: MockWorld };
type DocCtx = Ctx & { md: MockDoc };

function ctx(request: Request): Ctx | Response {
  const r = authed(request);
  if ('error' in r) return r.error;
  const world = worldOf(r.tenant);
  tickAll(world);
  return { tenant: r.tenant, world };
}

function docCtx(request: Request, id: unknown): DocCtx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  const md = c.world.documents.get(String(id));
  if (!md || md.doc.status === 'trashed') {
    return problem(404, 'NOT_FOUND', 'Document not found', 'The document does not exist or you cannot see it.');
  }
  return { ...c, md };
}

/** `Document` as CORE serves it (phase1-interfaces §2): + `rowVersion`, `failureReason`. */
const docBody = (md: MockDoc) => ({ ...md.doc, rowVersion: md.rowVersion, failureReason: md.failureReason ?? null });
const docResponse = (md: MockDoc, status = 200) => HttpResponse.json(docBody(md), { status, headers: { ETag: etagOf(md.rowVersion) } });

function folderPlain(node: MockFolderNode) {
  const { children: _c, ...folder } = node;
  return folder;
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
    if (!parent) return problem(404, 'NOT_FOUND', 'Folder not found');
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
    return HttpResponse.json(folderPlain(node), { status: 201, headers: { ETag: etagOf(1), Location: `/api/v1/folders/${node.id}` } });
  }),

  http.patch('*/api/v1/folders/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const node = c.world.folders.get(String(params.id));
    if (!node) return problem(404, 'NOT_FOUND', 'Folder not found');
    const version = c.world.folderVersions.get(node.id) ?? 1;
    const pre = ifMatch(request, version);
    if (pre) return pre;
    const name = ((await request.json()) as UpdateFolder).name?.trim();
    if (!name) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.');
    if (node.parentId && nameTaken(c.world, node.parentId, name, node.id)) return problem(409, 'NAME_CONFLICT', 'An item with this name already exists');
    node.name = name;
    const now = new Date().toISOString();
    const parent = node.parentId ? c.world.folders.get(node.parentId) : undefined;
    if (parent) {
      node.path = `${parent.path === '/' ? '' : parent.path}/${name}`;
      const entry = parent.children.find((ch) => ch.id === node.id);
      if (entry) Object.assign(entry, { name, updatedAt: now });
    }
    c.world.folderVersions.set(node.id, version + 1);
    return HttpResponse.json(folderPlain(node), { headers: { ETag: etagOf(version + 1) } });
  }),

  /* -------------------------------------------------------------- documents */
  http.get('*/api/v1/documents/:id', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    return docResponse(c.md);
  }),

  http.patch('*/api/v1/documents/:id', async ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const pre = ifMatch(request, c.md.rowVersion);
    if (pre) return pre;
    const name = ((await request.json()) as UpdateDocument).name?.trim();
    if (!name) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.');
    if (nameTaken(c.world, c.md.doc.folderId, name, c.md.doc.id)) return problem(409, 'NAME_CONFLICT', 'An item with this name already exists');
    const from = c.md.doc.name;
    c.md.doc.name = name;
    bumpDoc(c.md);
    addActivity(c.world, c.md, 'document.renamed', c.tenant.user, null, { from, to: name });
    return docResponse(c.md);
  }),

  http.post('*/api/v1/documents/:id/checkout', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, tenant } = c;
    if (md.doc.lock && md.doc.lock.lockedBy.id !== tenant.user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`, {
        lock: md.doc.lock,
      });
    }
    if (!md.doc.lock) {
      const now = Date.now();
      md.doc.lock = { lockedBy: tenant.user, lockedAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 24 * 3600_000).toISOString() };
      bumpDoc(md);
      addActivity(c.world, md, 'document.checked_out', tenant.user, md.doc.currentVersion?.versionNo ?? null);
    }
    return HttpResponse.json(md.doc.lock);
  }),

  http.delete('*/api/v1/documents/:id/checkout', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, tenant } = c;
    if (md.doc.lock && md.doc.lock.lockedBy.id !== tenant.user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`);
    }
    if (md.doc.lock) {
      md.doc.lock = null;
      bumpDoc(md);
      addActivity(c.world, md, 'document.checkout_cancelled', tenant.user, md.doc.currentVersion?.versionNo ?? null);
    }
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/documents/:id/checkin', async ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, tenant, world } = c;
    if (!request.headers.get('Idempotency-Key')) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const key = `checkin:${request.headers.get('Idempotency-Key')}`;
    const replay = world.idempotency.get(key);
    if (replay) return HttpResponse.json(replay, { status: 202 });
    const pre = ifMatch(request, md.rowVersion);
    if (pre) return pre;
    if (!md.doc.lock || md.doc.lock.lockedBy.id !== tenant.user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is not checked out by you', md.doc.lock ? `Checked out by ${md.doc.lock.lockedBy.displayName}.` : 'Check the document out first.');
    }
    const body = (await request.json()) as { uploadId?: string; comment?: string };
    if (!body.uploadId) {
      md.doc.lock = null;
      bumpDoc(md);
      addActivity(world, md, 'document.checkout_cancelled', tenant.user, md.doc.currentVersion?.versionNo ?? null);
      return docResponse(md);
    }
    const up = world.uploads.get(body.uploadId);
    if (!up || up.upload.status !== 'uploaded') return problem(422, 'UPLOAD_NOT_COMPLETE', 'Upload not complete');
    up.upload.status = 'consumed';
    const mj = createJob(world, { upload: up.upload, targetDocumentId: md.doc.id, comment: body.comment, submittedBy: tenant.user, source: 'checkin' });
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
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, tenant, world } = c;
    const v = versionOf(md, request);
    const n = Number(params.n);
    if (!v || !v.pageCount || n < 1 || n > v.pageCount) return problem(404, 'NOT_FOUND', 'Page not found');
    if (n === 1) {
      // View audit with dedupe (D-11): one "viewed" per user and version per minute.
      const key = `${tenant.user.id}:${v.versionNo}`;
      const last = md.lastViewed.get(key) ?? 0;
      if (Date.now() - last > 60_000) {
        md.lastViewed.set(key, Date.now());
        addActivity(world, md, 'document.viewed', tenant.user, v.versionNo);
      }
    }
    const size = new URL(request.url).searchParams.get('size') ?? 'view';
    return new HttpResponse(pageSvg(md.doc.name, n, v.versionNo, size), {
      headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=300' },
    });
  }),

  http.get('*/api/v1/documents/:id/thumbnail', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const v = versionOf(c.md, request);
    if (!v?.pageCount || c.md.doc.status !== 'active') return problem(404, 'NOT_FOUND', 'No thumbnail yet');
    return new HttpResponse(pageSvg(c.md.doc.name, 1, v.versionNo, 'thumb'), { headers: { 'Content-Type': 'image/svg+xml' } });
  }),

  http.get('*/api/v1/documents/:id/content', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const v = versionOf(c.md, request);
    if (!v) return problem(404, 'NOT_FOUND', 'Version not found');
    addActivity(c.world, c.md, 'document.downloaded', c.tenant.user, v.versionNo);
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
    if (body.targetFolderId && !c.world.folders.get(body.targetFolderId)) return problem(404, 'NOT_FOUND', 'Folder not found');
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
      submittedBy: c.tenant.user,
      source: 'upload',
    });
    c.world.idempotency.set(`ingest:${idem}`, mj.job.id);
    return HttpResponse.json(mj.job, { status: 202, headers: { Location: `/api/v1/ingest/${mj.job.id}` } });
  }),

  http.get('*/api/v1/ingest/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const mj = c.world.jobs.get(String(params.id));
    return mj ? HttpResponse.json(mj.job) : problem(404, 'NOT_FOUND', 'Ingest job not found');
  }),
];
