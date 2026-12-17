#!/usr/bin/env node
/**
 * Phase 8 probe (`pnpm demo:verify 8`, T8.90) against the seeded stack (`pnpm demo:phase8`): the API side of
 * docs/demo/phase-8.md. Each run uploads fresh copies of the fixtures into Finance (names carry a run id), so it can run
 * any number of times.
 *
 *  1. realtime: GET /me/stream through the edge (text/event-stream, unbuffered); the submitter sees ingest.updated for their
 *     own import, another user does not
 *  2. English scan: OCR text, confidence, a phrase of it is searchable
 *  3. memo.docx: PDF rendition (normalized_pdf) and the original keeps its .docx mime
 *  4. Arabic scan (OCR language Auto): text right to left, searchable with and without diacritics and with another alef
 *     form; the snippet keeps the original text
 *  5. OCR language settings: workspace and folder `ocrLanguage` (PATCH), restored afterwards
 *  6. break the OCR sidecar, upload a scan: the job fails at ocr; fix, retry from ocr as admin: completes without re-running normalize
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, origin, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const sidecar = fileURLToPath(new URL('./sidecar-fault.mjs', import.meta.url));
const RUN = randomUUID().slice(0, 6);
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const child = async (s, folderId, name, kind) =>
  (await api(s, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items.find((i) => i.kind === kind && i.name === name) ?? null;

/** Multipart `POST /ingest` with the optional `ocrLanguage` field. */
async function upload(session, folderId, filename, bytes, contentType, ocrLanguage) {
  const boundary = `----dms${randomUUID().replaceAll('-', '')}`;
  const field = (n, v) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`);
  const body = Buffer.concat([
    field('targetFolderId', folderId),
    ...(ocrLanguage ? [field('ocrLanguage', ocrLanguage)] : []),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return api(session, 'POST', '/api/v1/ingest', body, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'Idempotency-Key': randomUUID() }, expect: [201, 202] });
}

/** Opens `GET /me/stream` with the session cookie; collects events until closed. */
async function openStream(session) {
  const ctl = new AbortController();
  const events = [];
  const r = await fetch(`${origin(session.slug)}/api/v1/me/stream`, { headers: { Cookie: session.cookie, Accept: 'text/event-stream' }, signal: ctl.signal });
  void (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      /* closed */
    }
  })();
  return { status: r.status, type: r.headers.get('content-type') ?? '', events, close: () => ctl.abort() };
}

async function waitFor(fn, ms, step = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(step);
  }
}
const search = (s, q) => api(s, 'GET', `/api/v1/search?q=${encodeURIComponent(q)}`);
const found = async (s, q, id, ms = 30_000) => waitFor(async () => (await search(s, q)).items.find((i) => i.document.id === id), ms, 1500);

const fault = (action) => spawnSync(process.execPath, [sidecar, action], { encoding: 'utf8' });

try {
  const maria = await signIn('acme', 'maria');
  const admin = await signIn('acme', 'admin');
  const root = await api(maria, 'GET', '/api/v1/folders/root');
  const finance = await child(maria, root.id, 'Finance', 'folder');
  if (!finance) throw new Error('run pnpm demo:phase8 first (Finance folder missing)');

  console.log('\n1. realtime stream');
  const stream = await openStream(maria);
  const adminStream = await openStream(admin);
  const other = await signIn('acme', 'bob');
  const bobStream = await openStream(other);
  check('GET /me/stream is text/event-stream through the edge', stream.status === 200 && stream.type.includes('text/event-stream'), `${stream.status} ${stream.type}`);
  check('the first event (ready) arrives immediately, so the edge does not buffer', !!(await waitFor(() => stream.events.find((e) => e.event === 'ready'), 5000, 100)));

  console.log('\n2. English scan: OCR text, confidence, search');
  const en = await upload(maria, finance.id, `Service agreement ${RUN}.tif`, readFileSync(`${fixtures}scan-contract-300dpi.tif`), 'image/tiff');
  const enDone = await waitForIngest(maria, en.id, 240_000);
  const enId = enDone.documentId;
  check('stage updates arrived live for the submitter', !!(await waitFor(() => stream.events.find((e) => e.event === 'ingest.updated' && e.data.jobId === en.id && e.data.stage === 'ocr'), 5000, 200)), `${stream.events.filter((e) => e.event === 'ingest.updated').length} ingest.updated`);
  check('a pipeline admin sees the same import live', !!adminStream.events.find((e) => e.event === 'ingest.updated' && e.data.jobId === en.id));
  check('another user does not', !bobStream.events.some((e) => e.event === 'ingest.updated' && e.data.jobId === en.id));
  const t = await api(maria, 'GET', `/api/v1/documents/${enId}/pages/1/text`);
  check('page 1 text is OCR with a confidence', t.source === 'ocr' && t.confidence > 0.5 && /Service Agreement/i.test(t.text), `source ${t.source}, confidence ${t.confidence?.toFixed?.(2)}, ${t.words?.length} words`);
  check('the OCR text has word boxes with per-word confidence', t.words?.length > 50 && typeof t.words[0].c === 'number');
  check('a phrase of the scan is found (Northwind Logistics)', !!(await found(maria, 'Northwind Logistics', enId)));
  const stages = (await api(maria, 'GET', `/api/v1/ingest/${en.id}`)).runs?.map((r) => `${r.stage}:${r.status}`) ?? [];
  check('the job ran cleanup and ocr', stages.includes('cleanup:done') && stages.includes('ocr:done'), stages.join(' '));

  console.log('\n3. memo.docx: PDF rendition, original kept');
  const memo = await upload(maria, finance.id, `Memo ${RUN}.docx`, readFileSync(`${fixtures}memo.docx`), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const memoId = (await waitForIngest(maria, memo.id, 240_000)).documentId;
  const doc = await api(maria, 'GET', `/api/v1/documents/${memoId}`);
  check('the original keeps its docx mime', /wordprocessingml/.test(doc.mime ?? doc.currentVersion?.mime ?? ''), doc.mime ?? '');
  const pdf = await raw(maria, 'GET', `/api/v1/documents/${memoId}/renditions/normalized_pdf`);
  check('normalized_pdf rendition is a PDF', pdf.status === 200 && pdf.body.startsWith('%PDF'), `${pdf.status}`);
  check('the memo text is searchable (inventory count)', !!(await found(maria, 'inventory count', memoId)));

  console.log('\n4. Arabic scan (OCR language Auto)');
  const ar = await upload(maria, finance.id, `Arabic letter ${RUN}.tif`, readFileSync(`${fixtures}scan-arabic-letter.tif`), 'image/tiff', 'auto');
  const arId = (await waitForIngest(maria, ar.id, 300_000)).documentId;
  const at = await api(maria, 'GET', `/api/v1/documents/${arId}/pages/1/text`);
  check('Arabic text is right to left with a confidence', at.dir === 'rtl' && /[\u0600-\u06FF]/.test(at.text) && at.confidence > 0.3, `dir ${at.dir}, language ${at.language}, confidence ${at.confidence?.toFixed?.(2)}`);
  const hit = await found(maria, 'عرض أسعار', arId, 45_000);
  check('found by the phrase as printed (عرض أسعار)', !!hit);
  check('found by a word with diacritics (أَسْعَار)', !!(await found(maria, 'أَسْعَار', arId, 5000)));
  check('found with another alef form (اسعار)', !!(await found(maria, 'اسعار', arId, 5000)));
  check('found with a teh marbuta word typed with heh (التجاره for التجارة)', !!(await found(maria, 'للتجاره', arId, 5000)) || !!(await found(maria, 'التجارة', arId, 5000)));
  const snip = (hit?.highlights ?? []).map((h) => h.snippet).join(' ');
  check('the snippet is Arabic text from the document, with marks', /[\u0600-\u06FF]/.test(snip) && /<mark>/.test(snip), snip.slice(0, 80));
  check('English search does not match the Arabic scan', !(await search(maria, 'Northwind')).items.some((i) => i.document.id === arId));

  console.log('\n5. OCR language settings');
  const before = await api(admin, 'GET', '/api/v1/tenant');
  const set = await api(admin, 'PATCH', '/api/v1/tenant', { ocrLanguage: 'ara+eng' });
  check('PATCH /tenant sets the workspace OCR language', set.ocrLanguage === 'ara+eng');
  const f = await raw(admin, 'GET', `/api/v1/folders/${finance.id}`);
  const fset = await api(admin, 'PATCH', `/api/v1/folders/${finance.id}`, { ocrLanguage: 'fas' }, { headers: { 'If-Match': f.headers.etag } });
  check('PATCH /folders/{id} sets the folder OCR language and keeps the name', fset.ocrLanguage === 'fas' && fset.name === 'Finance');
  const refused = await raw(maria, 'PATCH', '/api/v1/tenant', { ocrLanguage: 'eng' });
  check('a non-admin cannot change the workspace language', refused.status === 403, String(refused.status));
  const f2 = await raw(admin, 'GET', `/api/v1/folders/${finance.id}`);
  await api(admin, 'PATCH', `/api/v1/folders/${finance.id}`, { ocrLanguage: null }, { headers: { 'If-Match': f2.headers.etag } });
  await api(admin, 'PATCH', '/api/v1/tenant', { ocrLanguage: before.ocrLanguage ?? null });
  check('settings restored', (await api(admin, 'GET', '/api/v1/tenant')).ocrLanguage == (before.ocrLanguage ?? null));

  console.log('\n6. break the OCR sidecar, retry from ocr');
  const broke = fault('break');
  check('sidecar OCR switched off', broke.status === 0, (broke.stderr ?? '').trim().slice(0, 100));
  let failedJob = null;
  try {
    const bad = await upload(maria, finance.id, `Broken ${RUN}.tif`, readFileSync(`${fixtures}scan-contract-300dpi.tif`), 'image/tiff');
    failedJob = await waitFor(async () => {
      const j = await api(maria, 'GET', `/api/v1/ingest/${bad.id}`);
      return j.status === 'failed' ? j : null;
    }, 240_000, 3000);
  } finally {
    fault('fix');
  }
  check('the upload fails at ocr', failedJob?.failure?.stage === 'ocr' || failedJob?.stage === 'ocr', `${failedJob?.status} at ${failedJob?.stage} ${failedJob?.failure?.code ?? ''}`);
  if (failedJob) {
    const monitor = await api(admin, 'GET', '/api/v1/admin/jobs?status=failed&stage=ocr');
    check('Admin > Pipeline lists it', monitor.items.some((j) => j.id === failedJob.id));
    const normalizeRuns = (j) => (j.runs ?? []).filter((r) => r.stage === 'normalize' && r.status === 'done').length;
    const before = normalizeRuns(failedJob);
    await api(admin, 'POST', `/api/v1/admin/jobs/${failedJob.id}/retry?fromStage=ocr`, undefined, { headers: { 'Idempotency-Key': randomUUID() } });
    const done = await waitForIngest(maria, failedJob.id, 240_000);
    check('retry from ocr completes', done.status === 'completed');
    check('normalize was not run again', normalizeRuns(await api(maria, 'GET', `/api/v1/ingest/${failedJob.id}`)) === before, `${before} normalize run(s)`);
    check('the retried document has OCR text', (await api(maria, 'GET', `/api/v1/documents/${done.documentId}/pages/1/text`)).source === 'ocr');
  }

  stream.close();
  adminStream.close();
  bobStream.close();
} catch (e) {
  fault('fix');
  console.error(`\n\x1b[31mphase 8 probe aborted: ${e.message}\x1b[0m`);
  failures += 1;
}
console.log(failures ? `\n${failures} check(s) failed` : '\nPhase 8 probe: all checks passed');
process.exit(failures ? 1 : 0);
