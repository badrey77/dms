#!/usr/bin/env node
/**
 * Phase 3 API probes (run by `pnpm demo:verify 3` after `pnpm demo:phase3`), against the running compose stack.
 * The seeded documents are only read; the restore, recent-documents and preferences checks use a throw-away
 * document (trashed afterwards) and the user maria, so the browser demo starts from the seeded state.
 *
 *  1. Seed: "Annual report" has 120 pages; "ACME INV-4471" has v1 and v2 (v2 is current).
 *  2. Restore as new (T3.01): 428 without If-Match; 201 with it -> v2 = v1 (restoredFrom 1), page 1 of v2 renders.
 *  3. Recent documents (T3.02): an inline view puts the document first; trashing it removes it; checkedOutBy=me.
 *  4. Preferences (T3.03): PATCH density compact -> GET and /me agree; 400 on an unknown key; reset to default.
 *  5. Reading (PIPE T3.21-T3.23): the report's text layer has "revenue" 14 times (what Find counts), page text
 *     of the restored version equals v1's, and renditions/normalized_pdf answers byte ranges (pdf.js).
 *
 * Exits non-zero when any check fails.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ANNUAL_REPORT_PAGES, annualReport } from './fixtures/generate.mjs';
import { api, ingestFile, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const child = async (s, folderId, name, kind) =>
  (await api(s, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items.find((i) => i.kind === kind && i.name === name) ?? null;

try {
  const alice = await signIn('acme', 'alice');
  const maria = await signIn('acme', 'maria');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = await child(alice, root.id, 'Finance', 'folder');
  const invoices = finance && (await child(alice, finance.id, 'Invoices 2026', 'folder'));
  check('Finance/Invoices 2026 exist (demo:phase3 seed)', !!invoices);

  // 1. Seed
  const report = finance && (await child(alice, finance.id, 'Annual report', 'document'));
  check('"Annual report" is in Finance with 120 pages', report?.pageCount === 120, `pageCount = ${report?.pageCount}`);
  const inv = invoices && (await child(alice, invoices.id, 'ACME INV-4471', 'document'));
  const invVersions = inv ? await api(alice, 'GET', `/api/v1/documents/${inv.id}/versions`) : { items: [] };
  check('"ACME INV-4471" has v1 and v2 (v2 current)', inv?.currentVersionNo === 2 && invVersions.items.length === 2, `versions = ${invVersions.items.map((v) => v.versionNo).join(',')}`);

  // 2. Restore as new, on a throw-away document in Finance (maria is in finance).
  const job = await ingestFile(maria, finance.id, `_probe-${Date.now()}.pdf`, readFileSync(`${fixtures}invoice-acme.pdf`), 'application/pdf');
  const probeId = (await waitForIngest(maria, job.id)).documentId;
  const noIfMatch = await raw(maria, 'POST', `/api/v1/documents/${probeId}/versions/1/restore`, {});
  check('restore without If-Match -> 428', noIfMatch.status === 428, `status = ${noIfMatch.status}`);
  const etag = (await raw(maria, 'GET', `/api/v1/documents/${probeId}`)).headers.etag;
  const restored = await raw(maria, 'POST', `/api/v1/documents/${probeId}/versions/1/restore`, {}, { headers: { 'If-Match': etag } });
  const cv = restored.json?.currentVersion;
  check('restore v1 -> 201, v2 restoredFrom 1, source restore', restored.status === 201 && cv?.versionNo === 2 && cv?.restoredFrom === 1 && cv?.source === 'restore', `status = ${restored.status}`);
  const page = await raw(maria, 'GET', `/api/v1/documents/${probeId}/pages/1?version=2&size=thumb`);
  check('page 1 of the restored version is served (pages copied)', page.status === 200 || page.status === 302, `status = ${page.status}`);
  const [t1, t2] = await Promise.all([1, 2].map((v) => api(maria, 'GET', `/api/v1/documents/${probeId}/pages/1/text?version=${v}`)));
  check('page text of the restored version equals v1 (text renditions copied)', t1.text.length > 0 && t2.text === t1.text && t2.words.length === t1.words.length, `${t2.words.length} words`);
  const renditions = await api(maria, 'GET', `/api/v1/documents/${probeId}/renditions?version=2`);
  check('the restored version lists ocr_text / ocr_words renditions', ['ocr_text', 'ocr_words'].every((k) => renditions.items.some((r) => r.kind === k)));

  // 3. Recent documents and checked out by me.
  await raw(maria, 'GET', `/api/v1/documents/${probeId}/content?disposition=inline`);
  const recent = await api(maria, 'GET', '/api/v1/me/recent-documents');
  check('an inline view puts the document first in /me/recent-documents', recent.items[0]?.id === probeId, `first = ${recent.items[0]?.name}`);
  await api(maria, 'POST', `/api/v1/documents/${probeId}/checkout`);
  const mine = await api(maria, 'GET', '/api/v1/documents?checkedOutBy=me');
  check('GET /documents?checkedOutBy=me lists the checked-out document', mine.items.some((i) => i.id === probeId));
  const etag2 = (await raw(maria, 'GET', `/api/v1/documents/${probeId}`)).headers.etag;
  await api(maria, 'DELETE', `/api/v1/documents/${probeId}`, undefined, { headers: { 'If-Match': etag2 } });
  const after = await api(maria, 'GET', '/api/v1/me/recent-documents');
  check('a trashed document leaves recent documents', !after.items.some((i) => i.id === probeId));

  // 4. Preferences.
  const set = await api(maria, 'PATCH', '/api/v1/me/preferences', { density: 'compact' });
  const me = await api(maria, 'GET', '/api/v1/me');
  check('PATCH density compact -> GET /me.preferences agrees', set.density === 'compact' && me.preferences?.density === 'compact');
  const bad = await raw(maria, 'PATCH', '/api/v1/me/preferences', { fontSize: 12 });
  check('unknown preference key -> 400', bad.status === 400, `status = ${bad.status}`);
  const reset = await api(maria, 'PATCH', '/api/v1/me/preferences', { density: null });
  check('density null -> back to the default', reset.density === 'comfortable');

  // 5. Reading: the report's text (what Find in document counts) and ranged PDF delivery.
  if (report) {
    const texts = [];
    for (let n = 1; n <= ANNUAL_REPORT_PAGES; n += 20) {
      const batch = Array.from({ length: Math.min(20, ANNUAL_REPORT_PAGES - n + 1) }, (_, i) => n + i);
      texts.push(...(await Promise.all(batch.map((p) => api(alice, 'GET', `/api/v1/documents/${report.id}/pages/${p}/text`)))));
    }
    const hits = texts.reduce((sum, t) => sum + (t.text.match(/revenue/gi)?.length ?? 0), 0);
    const pages = texts.filter((t) => /revenue/i.test(t.text)).length;
    check(`"revenue" ${annualReport().revenueHits} times in the report's text layer`, hits === annualReport().revenueHits, `${hits} hits on ${pages} pages`);
    const words = texts[0].words;
    check('word boxes are fractions of the page', words.length > 0 && words.every((w) => w.x >= 0 && w.y >= 0 && w.x + w.w <= 1.0001 && w.y + w.h <= 1.0001));
    const head = await raw(alice, 'GET', `/api/v1/documents/${report.id}/renditions/normalized_pdf`, undefined, { headers: { Range: 'bytes=0-65535' } });
    check('renditions/normalized_pdf answers a byte range (206, Accept-Ranges)', head.status === 206 && head.headers['accept-ranges'] === 'bytes' && /^bytes 0-65535\/\d+$/.test(head.headers['content-range'] ?? ''), `status = ${head.status}, ${head.headers['content-range']}`);
    const past = await raw(alice, 'GET', `/api/v1/documents/${report.id}/content?disposition=inline`, undefined, { headers: { Range: 'bytes=999999999-' } });
    check('a range past the end -> 416', past.status === 416, `status = ${past.status}`);
  }
} catch (e) {
  check('probe ran', false, e instanceof Error ? e.message : String(e));
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${failed ? `${failed} Phase 3 check(s) FAILED` : 'All Phase 3 API checks passed.'}`);
process.exit(failed ? 1 : 0);
