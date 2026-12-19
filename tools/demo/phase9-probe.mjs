#!/usr/bin/env node
/**
 * Phase 9 probe (`pnpm demo:verify 9`, T9.90) against the seeded stack (`pnpm demo:phase9`): the API side of
 * docs/demo/phase-9.md. Each run uploads 5 invoice scans (names carry a run id) into Finance / Invoice inbox:
 *
 *  1. rules: the admin lists the classification rules (Invoice) and dry-runs the test route; alice (no admin right) gets 403
 *  2. upload 5 invoices (4 clean, 1 degraded) as alice: the clean ones end active with extracted fields, source
 *     `extraction`, a confidence and a word box; the degraded one waits in review with a machine-readable reason on the vendor
 *  3. the queue: ivan (review.process) sees the item, alice does not; claiming is a lease (the admin gets 409)
 *  4. ivan corrects the vendor and submits: the job resumes and completes, the document is active, the value has source `review`
 *  5. search: `vendor:"Acme SA"` finds the filed invoice (and the amount filter works on extracted values)
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/invoices/', import.meta.url));
const RUN = randomUUID().slice(0, 6);
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(step);
  }
}
async function upload(session, folderId, filename, bytes) {
  const boundary = `----dms${randomUUID().replaceAll('-', '')}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="targetFolderId"\r\n\r\n${folderId}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return api(session, 'POST', '/api/v1/ingest', body, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'Idempotency-Key': randomUUID() }, expect: [201, 202] });
}
const kids = async (s, id) => (await api(s, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;

/**
 * The fixtures carry fixed vendors and invoice numbers, so a second upload is a POSSIBLE_DUPLICATE of the first
 * (trashed documents do not count). Earlier runs (this probe, the Playwright demo, a manual demo) are cleared: open
 * review items of the inbox are rejected by ivan, then every document of the inbox goes to the Trash.
 */
async function clearInbox(alice, ivan, inboxId) {
  for (const it of (await api(ivan, 'GET', `/api/v1/review-items?folderId=${inboxId}&limit=100`)).items) {
    await raw(ivan, 'POST', `/api/v1/review-items/${it.id}/claim`);
    await raw(ivan, 'POST', `/api/v1/review-items/${it.id}/reject`, { reason: 'phase 9 probe: clearing earlier runs' });
  }
  let n = 0;
  for (const d of (await kids(alice, inboxId)).filter((i) => i.kind === 'document')) {
    const g = await raw(alice, 'GET', `/api/v1/documents/${d.id}`);
    if (g.status !== 200 || JSON.parse(g.body).status === 'trashed') continue;
    const r = await raw(alice, 'DELETE', `/api/v1/documents/${d.id}`, undefined, { headers: { 'If-Match': g.headers.etag } });
    if (r.status < 300) n += 1;
  }
  return n;
}
try {
  const alice = await signIn('acme', 'alice');
  const ivan = await signIn('acme', 'ivan');
  const admin = await signIn('acme', 'admin');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = (await kids(alice, root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  const inbox = finance && (await kids(alice, finance.id)).find((i) => i.kind === 'folder' && i.name === 'Invoice inbox');
  if (!inbox) throw new Error('run pnpm demo:phase9 first (Finance / Invoice inbox missing)');
  console.log(`  cleared Invoice inbox: ${await clearInbox(alice, ivan, inbox.id)} document(s) of earlier runs moved to the Trash`);

  console.log('\n1. rules admin');
  const rules = await api(admin, 'GET', '/api/v1/admin/classification/rules');
  const invoice = rules.items.find((r) => r.key === 'invoice');
  check('the Invoice template lists its rules', !!invoice && invoice.classificationRules.keywords.length >= 2);
  check('a non-admin gets 403', (await raw(alice, 'GET', '/api/v1/admin/classification/rules')).status === 403);

  console.log('\n2. five invoices through classify, extract, validate');
  const files = ['invoice-1.png', 'invoice-2.png', 'invoice-3.png', 'invoice-4.png', 'invoice-5-degraded.png'];
  const jobs = [];
  for (const f of files) jobs.push({ f, job: await upload(alice, inbox.id, `${RUN} ${f}`, readFileSync(`${fixtures}${f}`)) });
  const settled = [];
  for (const j of jobs) {
    const done = await waitFor(async () => {
      const job = await api(alice, 'GET', `/api/v1/ingest/${j.job.id}`);
      return ['completed', 'failed', 'cancelled', 'review'].includes(job.status) ? job : null;
    }, 300_000, 2000);
    settled.push({ ...j, done });
  }
  const clean = settled.filter((s) => s.done?.status === 'completed');
  const waiting = settled.filter((s) => s.done?.status === 'review');
  check('4 invoices are filed without a human', clean.length === 4, settled.map((s) => `${s.f}:${s.done?.status}`).join(' '));
  check('1 invoice waits in review', waiting.length === 1 && waiting[0].f === 'invoice-5-degraded.png');
  const VENDORS = { 'invoice-1.png': 'Globex SARL', 'invoice-2.png': 'Initech Maroc', 'invoice-3.png': 'Northwind Logistics', 'invoice-4.png': 'Umbrella Services' };
  for (const c of clean) {
    const md = await api(alice, 'GET', `/api/v1/documents/${c.done.documentId}/metadata`);
    const n = c.f.match(/invoice-(\d)/)[1];
    const p = md.provenance ?? {};
    check(
      `${c.f}: template Invoice with invoice no, vendor, date and amount`,
      md.template?.key === 'invoice' && md.values?.invoice_no === `INV-2026-010${n}` && md.values?.vendor === VENDORS[c.f] && !!md.values?.date && md.values?.amount?.amount > 0,
      JSON.stringify(md.values),
    );
    check(
      `${c.f}: values have source extraction and a confidence at or above 0.8`,
      ['invoice_no', 'vendor', 'date', 'amount'].every((k) => p[k]?.source === 'extraction' && p[k].confidence >= 0.8),
      JSON.stringify(p),
    );
  }

  console.log('\n3. the queue');
  const queue = await api(ivan, 'GET', '/api/v1/review-items');
  const mine = queue.items.find((i) => waiting[0] && i.documentId === waiting[0].done.documentId);
  check('ivan sees the degraded invoice in the queue', !!mine, `count ${queue.count}`);
  const low = mine?.reasons.find((r) => r.code === 'LOW_CONFIDENCE' && r.field === 'vendor');
  check('the only reason is LOW_CONFIDENCE on vendor, below the 0.8 threshold', mine?.reasons.length === 1 && !!low && low.confidence < 0.8 && low.threshold === 0.8, JSON.stringify(mine?.reasons));
  console.log(`  vendor confidence of the degraded invoice: ${low ? Math.round(low.confidence * 100) : '?'}%`);
  check('the vendor was read as "Acme SA" with a word box', mine?.proposed?.vendor?.value === 'Acme SA' && !!mine?.proposed?.vendor?.bbox, JSON.stringify(mine?.proposed?.vendor));
  check('alice (no review.process) gets 403', (await raw(alice, 'GET', '/api/v1/review-items')).status === 403);
  if (!mine) throw new Error('no review item to work on');
  await api(ivan, 'POST', `/api/v1/review-items/${mine.id}/claim`);
  check('a claim is a lease: a second reviewer gets 409', (await raw(admin, 'POST', `/api/v1/review-items/${mine.id}/claim`)).status === 409);

  console.log('\n4. correct and submit');
  // Click-to-capture: a click in the middle of the vendor's box reads the phrase under it.
  const b = mine.proposed.vendor.bbox;
  const cap = await api(ivan, 'POST', `/api/v1/review-items/${mine.id}/capture`, { fieldKey: 'vendor', page: b.page, x: b.x + b.w / 2, y: b.y + b.h / 2 });
  check('a click on the vendor captures "Acme SA"', cap.captured?.value === 'Acme SA' && cap.captured?.source === 'review', JSON.stringify(cap.captured));
  const sub = await raw(ivan, 'POST', `/api/v1/review-items/${mine.id}/submit`, { values: { vendor: { value: cap.captured?.value, bbox: cap.captured?.bbox } } });
  check('submit answers 200', sub.status === 200, `${sub.status} ${sub.body.slice(0, 200)}`);
  const done = await waitForIngest(alice, waiting[0].job.id, 120_000);
  const md = await api(alice, 'GET', `/api/v1/documents/${done.documentId}/metadata`);
  check('the job resumed at validate and completed', done.status === 'completed');
  check('the vendor is the reviewer value, source review', md.values?.vendor === 'Acme SA' && md.provenance?.vendor?.source === 'review', JSON.stringify({ v: md.values?.vendor, p: md.provenance?.vendor }));
  check('the queue no longer holds the item', !(await api(ivan, 'GET', '/api/v1/review-items')).items.some((i) => i.id === mine.id));

  console.log('\n5. search the extracted values');
  const hit = await waitFor(async () => (await api(alice, 'GET', `/api/v1/search?q=${encodeURIComponent('amount:>1000 vendor:"Acme SA"')}`)).items.find((i) => i.document.id === done.documentId), 30_000, 1500);
  check('amount:>1000 vendor:"Acme SA" finds the reviewed invoice', !!hit);

  // Leave the inbox empty for the Playwright demo that follows (same fixtures, same invoice numbers).
  console.log(`  cleanup: ${await clearInbox(alice, ivan, inbox.id)} document(s) of this run moved to the Trash`);
} catch (e) {
  console.error(`\n\x1b[31mphase 9 probe failed: ${e.message}\x1b[0m`);
  failures += 1;
}
process.exit(failures ? 1 : 0);
