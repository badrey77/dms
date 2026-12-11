import { http, HttpResponse, type HttpHandler } from 'msw';
import type { DocumentListItem, DocumentVersion, PageText } from '../generated/model';
import { DEFAULT_PREFERENCES, withDefaultPreferences, type Preferences, type RecentDocument } from '../phase3/types';
import { problem, storage } from './common';
import { aclDenied, ctx, docBody, docCtx } from './phase1';
import { mockPageLines, mockPageText, mockPdfFor, parseRange } from './pdf';
import { addActivity, bumpDoc, contentRevision, etagOf, newId, recordView, rightsFor, type MockDoc, type MockWorld } from './world';

/**
 * Phase 3 mock routes (docs/planning/phase3-interfaces-ui.md): the PDF original with Range support (pdf.js),
 * the page text layer, restore a version as new, recently viewed, `?checkedOutBy=me`, and preferences.
 * Registered before the Phase 1/2 routes; a resolver returning `undefined` falls through to them.
 */

const isPdf = (mime: string | null | undefined, name: string) => mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf');

function versionFor(md: MockDoc, request: Request): DocumentVersion | undefined {
  const v = new URL(request.url).searchParams.get('version');
  if (!v) return md.doc.currentVersion ?? undefined;
  return md.versions.find((x) => x.versionNo === Number(v));
}

function pdfOf(md: MockDoc, v: DocumentVersion): Uint8Array {
  return mockPdfFor(md.doc.id, md.doc.name, v.pageCount ?? 1, contentRevision(md, v.versionNo));
}

function folderPathOf(world: MockWorld, folderId: string) {
  return world.folders.get(folderId)?.path ?? '';
}

function listItem(world: MockWorld, md: MockDoc, rights: DocumentListItem['rights']): DocumentListItem {
  return {
    ...docBody(md, rights),
    kind: 'document',
    folderPath: folderPathOf(world, md.doc.folderId),
    trashedAt: null,
    trashedBy: null,
    currentVersionNo: md.doc.currentVersion?.versionNo ?? null,
    mime: md.doc.currentVersion?.mime ?? null,
    pageCount: md.doc.currentVersion?.pageCount ?? null,
  } as DocumentListItem;
}

function preferencesOf(world: MockWorld, userId: string): Preferences {
  return world.preferences?.get(userId) ?? DEFAULT_PREFERENCES;
}

export const phase3Handlers: HttpHandler[] = [
  /* -------------------------------------------------------------- content: real PDF + Range (T3.23) */
  http.get('*/api/v1/documents/:id/content', ({ request, params }) => {
    const attachment = new URL(request.url).searchParams.get('disposition') === 'attachment';
    const c = docCtx(request, params.id, attachment ? 'download' : 'readContent');
    if (c instanceof Response) return c;
    const v = versionFor(c.md, request);
    if (!v) return problem(404, 'NOT_FOUND', 'Version not found');
    // Knob for e2e: `dms.mock.contentFails=1` makes the original unavailable (the viewer falls back to page images).
    if (storage().getItem('dms.mock.contentFails') === '1') return problem(503, 'STORAGE_UNAVAILABLE', 'Content unavailable');
    // Non-PDF originals keep the Phase 1 behaviour (an image stands in for the file).
    if (!isPdf(v.mime, v.originalFilename ?? c.md.doc.name)) return undefined;
    const bytes = pdfOf(c.md, v);
    const range = parseRange(request.headers.get('Range'), bytes.length);
    if (range === 'invalid') {
      return new HttpResponse(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } });
    }
    if (attachment) addActivity(c.world, c.md, 'document.downloaded', c.user, v.versionNo);
    else if (!range || range.start === 0) recordView(c.world, c.md, c.user, v.versionNo);
    const filename = v.originalFilename ?? c.md.doc.name;
    const headers: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="${filename.replace(/"/g, '')}"`,
      'Cache-Control': 'private, max-age=60',
    };
    if (!range) {
      return new HttpResponse(bytes.slice(), { status: 200, headers: { ...headers, 'Content-Length': String(bytes.length) } });
    }
    const body = bytes.slice(range.start, range.end + 1);
    return new HttpResponse(body, {
      status: 206,
      headers: { ...headers, 'Content-Length': String(body.length), 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}` },
    });
  }),

  /* -------------------------------------------------------------- page text layer (T3.21/T3.23) */
  http.get('*/api/v1/documents/:id/pages/:n/text', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const v = versionFor(c.md, request);
    const n = Number(params.n);
    if (!v || !v.pageCount || n < 1 || n > v.pageCount) return problem(404, 'NOT_FOUND', 'Page not found');
    if (!isPdf(v.mime, v.originalFilename ?? c.md.doc.name)) {
      // Scans have no text before OCR (Phase 8): an empty text layer.
      const empty: PageText = { pageNo: n, text: '', words: [], confidence: null, source: 'ocr' };
      return HttpResponse.json(empty);
    }
    const lines = mockPageLines(c.md.doc.name, n, v.pageCount, contentRevision(c.md, v.versionNo));
    return HttpResponse.json(mockPageText(lines, n), { headers: { 'Cache-Control': 'private, max-age=300' } });
  }),

  /* -------------------------------------------------------------- restore as new version (T3.01) */
  http.post('*/api/v1/documents/:id/versions/:n/restore', async ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const { md, user, world } = c;
    const idem = request.headers.get('Idempotency-Key');
    if (!idem) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const replayKey = `restore:${md.doc.id}:${idem}`;
    if (world.idempotency.has(replayKey)) {
      return HttpResponse.json(docBody(md, rightsFor(world, c.me, 'document', md.doc.id)), { status: 201, headers: { ETag: etagOf(md.rowVersion) } });
    }
    if (md.doc.lock && md.doc.lock.lockedBy.id !== user.id) {
      return problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`, { lock: md.doc.lock });
    }
    if (!c.rights.includes('editContent')) return aclDenied();
    const header = request.headers.get('If-Match');
    if (!header) return problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required');
    if (header.trim() !== '*' && header.trim() !== etagOf(md.rowVersion)) {
      return problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)', 'Someone else changed this item. Reload it and try again.');
    }
    const fromNo = Number(params.n);
    const source = md.versions.find((x) => x.versionNo === fromNo);
    if (!source) return problem(404, 'NOT_FOUND', 'Version not found');
    let comment: string | null = null;
    try {
      const body = (await request.json()) as { comment?: string } | null;
      comment = body?.comment?.trim() || null;
    } catch {
      /* no body */
    }
    const versionNo = (md.versions.at(-1)?.versionNo ?? 0) + 1;
    const version: DocumentVersion = {
      ...source,
      id: newId(world),
      versionNo,
      label: null,
      source: 'restore',
      comment: comment ?? `Restored from v${fromNo}`,
      createdAt: new Date().toISOString(),
      createdBy: user,
    };
    md.versions.push(version);
    md.contentRev = { ...md.contentRev, [versionNo]: contentRevision(md, fromNo) };
    md.doc.currentVersion = version;
    bumpDoc(md);
    addActivity(world, md, 'document.version_restored', user, versionNo, { fromVersionNo: fromNo });
    world.idempotency.set(replayKey, versionNo);
    const rights = rightsFor(world, c.me, 'document', md.doc.id);
    return HttpResponse.json(docBody(md, rights), { status: 201, headers: { ETag: etagOf(md.rowVersion), Location: `/api/v1/documents/${md.doc.id}/versions/${versionNo}` } });
  }),

  /* -------------------------------------------------------------- home (T3.02) */
  http.get('*/api/v1/me/recent-documents', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const limit = Math.min(Math.max(Number(new URL(request.url).searchParams.get('limit') ?? 10) || 10, 1), 50);
    const items: RecentDocument[] = [];
    for (const view of c.world.views?.get(c.user.id) ?? []) {
      const md = c.world.documents.get(view.documentId);
      if (!md || md.doc.status === 'trashed') continue;
      const rights = rightsFor(c.world, c.me, 'document', md.doc.id);
      if (!rights.includes('readMeta')) continue;
      items.push({
        id: md.doc.id,
        name: md.doc.name,
        folderId: md.doc.folderId,
        folderPath: folderPathOf(c.world, md.doc.folderId),
        status: md.doc.status,
        mime: md.doc.currentVersion?.mime ?? null,
        pageCount: md.doc.currentVersion?.pageCount ?? null,
        currentVersionNo: md.doc.currentVersion?.versionNo ?? null,
        lock: md.doc.lock,
        rights,
        viewedAt: view.at,
      });
      if (items.length >= limit) break;
    }
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.get('*/api/v1/documents', ({ request }) => {
    const url = new URL(request.url);
    if (url.searchParams.get('checkedOutBy') !== 'me') return undefined; // trash list etc.: Phase 2 handler
    const c = ctx(request);
    if (c instanceof Response) return c;
    const items = [...c.world.documents.values()]
      .filter((md) => md.doc.status !== 'trashed' && md.doc.lock?.lockedBy.id === c.user.id)
      .map((md) => ({ md, rights: rightsFor(c.world, c.me, 'document', md.doc.id) }))
      .filter(({ rights }) => rights.includes('readMeta'))
      .sort((a, b) => (b.md.doc.lock?.lockedAt ?? '').localeCompare(a.md.doc.lock?.lockedAt ?? ''))
      .map(({ md, rights }) => listItem(c.world, md, rights));
    return HttpResponse.json({ items, nextCursor: null });
  }),

  /* -------------------------------------------------------------- preferences (T3.03) */
  http.get('*/api/v1/me/preferences', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    return HttpResponse.json(preferencesOf(c.world, c.user.id));
  }),

  http.patch('*/api/v1/me/preferences', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    let patch: Record<string, unknown>;
    try {
      patch = (await request.json()) as Record<string, unknown>;
    } catch {
      return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send a JSON object.');
    }
    const errors: Array<{ path: string; message: string; code: string }> = [];
    if ('density' in patch && patch.density !== 'compact' && patch.density !== 'comfortable') errors.push({ path: 'density', message: 'Invalid enum value', code: 'invalid_enum_value' });
    if ('language' in patch && patch.language !== null && patch.language !== 'en' && patch.language !== 'fr') errors.push({ path: 'language', message: 'Invalid enum value', code: 'invalid_enum_value' });
    if ('defaultView' in patch && !['page', 'text', 'both'].includes(String(patch.defaultView))) errors.push({ path: 'defaultView', message: 'Invalid enum value', code: 'invalid_enum_value' });
    if (errors.length) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Some preferences are not valid.', { errors });
    const next = withDefaultPreferences({ ...preferencesOf(c.world, c.user.id), ...patch });
    c.world.preferences ??= new Map();
    c.world.preferences.set(c.user.id, next);
    return HttpResponse.json(next);
  }),
];
