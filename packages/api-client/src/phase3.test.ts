import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  checkoutDocument,
  contentUrl,
  getDocumentWithEtag,
  getPageText,
  getPreferences,
  getRootFolder,
  listCheckedOutByMe,
  listDocumentActivity,
  listDocumentVersions,
  listFolderChildren,
  listRecentDocuments,
  pageImageUrl,
  restoreVersion,
  updatePreferences,
  withDefaultPreferences,
  DEFAULT_PREFERENCES,
  normalizedPdfUrl,
} from './index';
import { handlers, resetMockData, setMockUser } from './mocks';
import { buildMockPdf, mockPageLines, mockPageText, parseRange } from './mocks/pdf';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0');
  localStorage.setItem('dms.mock.sample', 'phase3');
  resetMockData();
});

async function findDoc(path: string[], name: string) {
  let folderId = (await getRootFolder()).id;
  for (const segment of path) {
    const page = await listFolderChildren(folderId, { limit: 200 });
    folderId = page.items.find((i) => i.name === segment)!.id;
  }
  const page = await listFolderChildren(folderId, { limit: 200 });
  const item = page.items.find((i) => i.name === name);
  if (!item) throw new Error(`${name} not found`);
  return item.id;
}

const fetchAbs = (path: string, init?: RequestInit) => fetch(new URL(path, window.location.origin), init);

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return e instanceof ApiError ? e.status : -1;
  }
}

describe('mock PDF', () => {
  it('is a well-formed PDF whose xref offsets point at the objects', () => {
    const pdf = buildMockPdf([mockPageLines('Annual report.pdf', 1, 2, 1), mockPageLines('Annual report.pdf', 2, 2, 1)]);
    const text = Array.from(pdf, (b) => String.fromCharCode(b)).join('');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    const xrefAt = Number(/startxref\n(\d+)/.exec(text)![1]);
    expect(text.slice(xrefAt, xrefAt + 4)).toBe('xref');
    const entries = [...text.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries).toHaveLength(3 + 2 * 2);
    entries.forEach((off, i) => expect(text.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
    expect(text).toContain('/Count 2');
    expect(text).toContain('(Group revenue rose to 412 million in 2026.) Tj');
  });

  it('gives exact normalised word boxes (Courier: 0.6 em per glyph)', () => {
    const t = mockPageText([{ text: 'Hello big world', size: 10 }], 1);
    expect(t.words.map((w) => w.t)).toEqual(['Hello', 'big', 'world']);
    expect(t.words[0]!.x).toBeCloseTo(72 / 612, 4);
    expect(t.words[0]!.w).toBeCloseTo((5 * 6) / 612, 4);
    expect(t.words[1]!.x).toBeCloseTo((72 + 6 * 6) / 612, 4);
    for (const w of t.words) {
      expect(w.y).toBeGreaterThan(0);
      expect(w.y + w.h).toBeLessThan(1);
    }
  });

  it('parses Range headers', () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=0-999', 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=200-300', 100)).toBe('invalid');
    expect(parseRange('items=0-1', 100)).toBe('invalid');
  });
});

describe('content and text (T3.23 mocks)', () => {
  it('serves the PDF inline with Range support and audits downloads', async () => {
    const id = await findDoc(['Finance'], 'Annual report.pdf');
    const full = await fetchAbs(contentUrl(id, { disposition: 'inline' }));
    expect(full.status).toBe(200);
    expect(full.headers.get('Content-Type')).toBe('application/pdf');
    expect(full.headers.get('Accept-Ranges')).toBe('bytes');
    const size = Number(full.headers.get('Content-Length'));
    expect((await full.arrayBuffer()).byteLength).toBe(size);
    expect(size).toBeGreaterThan(100_000);

    const part = await fetchAbs(contentUrl(id, { disposition: 'inline' }), { headers: { Range: 'bytes=0-1023' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe(`bytes 0-1023/${size}`);
    expect((await part.arrayBuffer()).byteLength).toBe(1024);

    const dl = await fetchAbs(contentUrl(id, { disposition: 'attachment' }));
    expect(dl.headers.get('Content-Disposition')).toMatch(/^attachment; filename="Annual report.pdf"/);
    const activity = await listDocumentActivity(id);
    expect(activity.items[0]!.action).toBe('document.downloaded');
    expect(activity.items.some((a) => a.action === 'document.viewed')).toBe(true);

    // pdf.js reads the normalized PDF (the original for a PDF) with ranges too.
    const norm = await fetchAbs(normalizedPdfUrl(id, { version: 1 }), { headers: { Range: 'bytes=0-1023' } });
    expect(norm.status).toBe(206);
    expect(norm.headers.get('Content-Range')).toBe(`bytes 0-1023/${size}`);
  });

  it('returns the text layer with normalised word boxes', async () => {
    const id = await findDoc(['Finance'], 'Annual report.pdf');
    const t = await getPageText(id, 1);
    expect(t).toMatchObject({ pageNo: 1, source: 'text_layer', truncated: false, confidence: null });
    expect(t.text).toContain('Group revenue rose');
    expect(t.words.find((w) => w.t === 'revenue')).toBeTruthy();
    expect(await status(getPageText(id, 121))).toBe(404);
  });
});

describe('restore as new version (T3.01 mocks)', () => {
  it('creates v3 with the content of v1, needs If-Match, is idempotent, and is refused while someone else holds the lock', async () => {
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const { etag } = await getDocumentWithEtag(id);
    expect(await status(restoreVersion(id, 1, { etag: null }))).toBe(428);
    expect(await status(restoreVersion(id, 1, { etag: 'W/"999"' }))).toBe(412);

    const key = 'restore-key-1';
    const restored = await restoreVersion(id, 1, { etag, idempotencyKey: key });
    expect(restored.data.currentVersion?.versionNo).toBe(3);
    expect(restored.etag).toBeTruthy();
    const replay = await restoreVersion(id, 1, { etag, idempotencyKey: key });
    expect(replay.data.currentVersion?.versionNo).toBe(3);
    const versions = await listDocumentVersions(id);
    expect(versions.items.map((v) => [v.versionNo, v.source])).toEqual([
      [3, 'restore'],
      [2, 'checkin'],
      [1, 'ingest'],
    ]);
    const [v1, v2, v3] = await Promise.all([getPageText(id, 1, { version: 1 }), getPageText(id, 1, { version: 2 }), getPageText(id, 1, { version: 3 })]);
    expect(v3.text).toBe(v1.text);
    expect(v2.text).not.toBe(v1.text);
    expect((await listDocumentActivity(id)).items.find((a) => a.action === 'document.version_restored')).toMatchObject({ versionNo: 3, details: { from: 1, comment: 'Restored from v1' } });
    expect(versions.items[0]).toMatchObject({ restoredFrom: 1, comment: 'Restored from v1' });

    // Bob (hr only) cannot see it; maria (finance) can, but not while alice holds the lock.
    await checkoutDocument(id);
    setMockUser('acme', 'maria');
    const fresh = await getDocumentWithEtag(id);
    const err = await restoreVersion(id, 1, { etag: fresh.etag }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('DOCUMENT_LOCKED');
  });
});

describe('home and preferences (T3.02, T3.03 mocks)', () => {
  it('lists recently viewed documents (newest first) and the documents checked out by me', async () => {
    const report = await findDoc(['Finance'], 'Annual report.pdf');
    const invoice = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    expect((await listRecentDocuments()).items).toEqual([]);
    await fetchAbs(contentUrl(report, { disposition: 'inline' }));
    await fetchAbs(pageImageUrl(invoice, 1, { size: 'thumb' }));
    expect((await listRecentDocuments()).items.map((d) => d.name)).toEqual(['Annual report.pdf']);
    await fetchAbs(pageImageUrl(invoice, 1, { size: 'view' }));
    const recent = await listRecentDocuments();
    expect(recent.items.map((d) => d.name)).toEqual(['INV-4471.pdf', 'Annual report.pdf']);
    expect(recent.items[1]).toMatchObject({ folderPath: '/Finance', pageCount: 120, lastVersionNo: 1 });
    expect(recent.items[0]!.lastViewedAt).toMatch(/^\d{4}-/);

    expect((await listCheckedOutByMe()).items).toEqual([]);
    await checkoutDocument(invoice);
    const mine = await listCheckedOutByMe();
    expect(mine.items.map((d) => [d.name, d.folderPath])).toEqual([['INV-4471.pdf', '/Finance/Invoices']]);
    setMockUser('acme', 'maria');
    expect((await listCheckedOutByMe()).items).toEqual([]);
    expect((await listRecentDocuments()).items).toEqual([]);
  });

  it('reads and merge-patches preferences per user, rejecting bad values', async () => {
    expect(await getPreferences()).toEqual(DEFAULT_PREFERENCES);
    expect(await updatePreferences({ density: 'compact' })).toEqual({ ...DEFAULT_PREFERENCES, density: 'compact' });
    // Nested objects are merged; `null` resets a key to its default.
    expect(await updatePreferences({ language: 'fr', viewer: { defaultMode: 'both' } })).toMatchObject({
      density: 'compact',
      language: 'fr',
      viewer: { defaultMode: 'both', thumbnails: true, zoom: 'fit-width' },
    });
    expect(await updatePreferences({ density: null })).toMatchObject({ density: 'comfortable', language: 'fr' });
    expect(await status(updatePreferences({ density: 'huge' as never }))).toBe(400);
    expect(await status(updatePreferences({ defaultView: 'both' } as never))).toBe(400);
    setMockUser('acme', 'bob');
    expect((await getPreferences()).density).toBe('comfortable');
  });

  it('fills defaults for partial or unknown preference documents', () => {
    expect(withDefaultPreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(withDefaultPreferences({ density: 'compact', language: 'de', viewer: { defaultMode: 'x', thumbnails: false } })).toEqual({
      ...DEFAULT_PREFERENCES,
      density: 'compact',
      viewer: { ...DEFAULT_PREFERENCES.viewer, thumbnails: false },
    });
  });
});
