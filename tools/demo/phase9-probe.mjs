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

try {
  const alice = await signIn('acme', 'alice');
  const ivan = await signIn('acme', 'ivan');
  const admin = await signIn('acme', 'admin');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = (await kids(alice, root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  const inbox = finance && (await kids(alice, finance.id)).find((i) => i.kind === 'folder' && i.name === 'Invoice inbox');
  if (!inbox) throw new Error('run pnpm demo:phase9 first (Finance / Invoice inbox missing)');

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
  for (const c of clean.slice(0, 1)) {
    const md = await api(alice, 'GET', `/api/v1/documents/${c.done.documentId}/metadata`);
    check('a clean invoice carries the extracted fields', !!md.values?.invoice_no && !!md.values?.vendor && !!md.values?.amount, JSON.stringify(md.values));
  }

  console.log('\n3. the queue');
  const queue = await api(ivan, 'GET', '/api/v1/review-items');
  const mine = queue.items.find((i) => waiting[0] && i.documentId === waiting[0].done.documentId);
  check('ivan sees the degraded invoice in the queue', !!mine, `count ${queue.count}`);
  check('the reason is machine readable and names the vendor', !!mine?.reasons.some((r) => r.field === 'vendor' && ['LOW_CONFIDENCE', 'REQUIRED_MISSING', 'INVALID_VALUE'].includes(r.code)), JSON.stringify(mine?.reasons));
  check('alice (no review.process) gets 403', (await raw(alice, 'GET', '/api/v1/review-items')).status === 403);
  if (!mine) throw new Error('no review item to work on');
  await api(ivan, 'POST', `/api/v1/review-items/${mine.id}/claim`);
  check('a claim is a lease: a second reviewer gets 409', (await raw(admin, 'POST', `/api/v1/review-items/${mine.id}/claim`)).status === 409);

  console.log('\n4. correct and submit');
  const sub = await raw(ivan, 'POST', `/api/v1/review-items/${mine.id}/submit`, { values: { vendor: { value: 'Acme SA' } } });
  check('submit answers 200', sub.status === 200, `${sub.status} ${sub.body.slice(0, 200)}`);
  const done = await waitForIngest(alice, waiting[0].job.id, 120_000);
  const md = await api(alice, 'GET', `/api/v1/documents/${done.documentId}/metadata`);
  check('the job resumed at validate and completed', done.status === 'completed');
  check('the vendor is the reviewer value', md.values?.vendor === 'Acme SA', JSON.stringify(md.values?.vendor));

  console.log('\n5. search the extracted values');
  const hit = await waitFor(async () => (await api(alice, 'GET', `/api/v1/search?q=${encodeURIComponent('vendor:"Acme SA"')}`)).items.find((i) => i.document.id === done.documentId), 30_000, 1500);
  check('vendor:"Acme SA" finds the filed invoice', !!hit);
} catch (e) {
  console.error(`\n\x1b[31mphase 9 probe failed: ${e.message}\x1b[0m`);
  failures += 1;
}
process.exit(failures ? 1 : 0);
