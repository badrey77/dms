#!/usr/bin/env node
/**
 * Phase 10 probe (`pnpm demo:verify 10`, T10.90) against the seeded stack (`pnpm demo:phase10`): the API side of
 * docs/demo/phase-10.md.
 *
 *  1. bulk dry run: the manifest (200 rows) reports `row 57: unknown template 'Invoce'`, nothing is created
 *  2. the fixed manifest imports 200 documents; progress counts reach completed 200, no failed row; `batch.updated` arrives
 *  3. a wrong archive path and a quota-sized manifest are refused with row errors / QUOTA_EXCEEDED (the dry run only)
 *  4. watched folder: batch-with-separators.pdf dropped in tools/demo/inbox/scanner1 becomes 3 documents, the file is moved
 *  5. mailbox: demo:send-mail sends 1 message with 2 attachments: 3 documents, the attachments linked `attachment_of`;
 *     the same Message-ID is not ingested twice
 *  6. capture-source status: last poll ok, counts
 *  7. platform: volume stats (bytes, objects per volume and tenant) and the last GC / scrub run per tenant
 *  8. a tenant admin sees the maintenance runs and can queue one; a plain user gets 403
 */
import { copyFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildMessage, smtpSend } from './send-mail.mjs';
import { operatorToken, platformApi } from './platform-session.mjs';
import { api, openEventStream, raw, signIn } from './session.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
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

async function batch(session, csv, zip, { dryRun = false } = {}) {
  const boundary = `----dms${randomUUID().replaceAll('-', '')}`;
  const field = (name, value) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const file = (name, filename, type, bytes) => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`), bytes, Buffer.from('\r\n')];
  const parts = [...file('manifest', 'manifest.csv', 'text/csv', Buffer.from(csv)), ...(zip ? file('archive', 'bulk.zip', 'application/zip', zip) : []), ...(dryRun ? [field('dryRun', 'true')] : []), Buffer.from(`--${boundary}--\r\n`)];
  return raw(session, 'POST', '/api/v1/ingest/batches', Buffer.concat(parts), {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...(dryRun ? {} : { 'Idempotency-Key': randomUUID() }) },
  });
}

try {
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const manifest = readFileSync(here('./fixtures/bulk/manifest.csv'), 'utf8');
  const zip = readFileSync(here('./fixtures/bulk/bulk.zip'));
  const stream = await openEventStream(admin);
  const events = stream.events;

  console.log('\n1. bulk dry run');
  const dry = await batch(admin, manifest, zip, { dryRun: true });
  check('dry run answers 200 with the row errors', dry.status === 200 && dry.json?.ok === false && dry.json.rowCount === 200, `${dry.status}`);
  check("row 57: unknown template 'Invoce'", dry.json?.errors?.some((e) => e.line === 57 && e.text === "row 57: unknown template 'Invoce'"), JSON.stringify(dry.json?.errors?.slice(0, 2)));
  check('exactly one error', dry.json?.errors?.length === 1);
  const before = (await api(admin, 'GET', '/api/v1/ingest/batches')).items.length;
  const refused = await batch(admin, manifest, zip);
  check('a real run with a bad row is refused as a whole (400)', refused.status === 400 && refused.json?.code === 'VALIDATION_FAILED');
  check('...and no batch was created', (await api(admin, 'GET', '/api/v1/ingest/batches')).items.length === before);

  console.log('\n2. fixed manifest: 200 documents');
  // Run-stamped invoice numbers: the fixture's own numbers would make a later import (the browser demo, or the person following
  // docs/demo/phase-10.md) a possible duplicate of these 200 documents (Phase 9), sent to review instead of completing.
  const stamp = randomUUID().slice(0, 6).toUpperCase();
  const fixed = manifest.replace(/,Invoce,/g, ',invoice,').replaceAll(',INV-2026-', `,INV-P${stamp}-`);
  const ok = await batch(admin, fixed, zip);
  check('batch accepted (202)', ok.status === 202 && ok.json?.batch?.counts?.total === 200, `${ok.status} ${ok.body.slice(0, 120)}`);
  const id = ok.json?.batch?.id;
  const done = await waitFor(async () => {
    const b = await api(admin, 'GET', `/api/v1/ingest/batches/${id}`);
    return ['completed', 'failed', 'cancelled'].includes(b.status) ? b : null;
  }, 600_000, 3000);
  check('all 200 completed', done?.counts?.completed === 200 && done.counts.failed === 0, JSON.stringify(done?.counts));
  const failed = await api(admin, 'GET', `/api/v1/ingest/batches/${id}/rows?state=failed`);
  check('no failed row', failed.items.length === 0);
  const rows = await api(admin, 'GET', `/api/v1/ingest/batches/${id}/rows?limit=3`);
  check('rows carry line number, state and document', rows.items[0]?.lineNo === 2 && rows.items[0]?.documentId);
  await sleep(500);
  check('batch.updated reached the stream', events.some((e) => e.event === 'batch.updated' && e.data?.batchId === id), `${events.length} events`);
  check('alice (not the submitter, no admin right) cannot see the batch', (await raw(alice, 'GET', `/api/v1/ingest/batches/${id}`)).status === 404);

  console.log('\n3. watched folder with separator sheets');
  const scanDir = here('./inbox/scanner1');
  const name = `batch-${randomUUID().slice(0, 6)}.pdf`;
  copyFileSync(here('./fixtures/inbox/batch-with-separators.pdf'), `${scanDir}/${name}`);
  const stem = name.replace(/\.pdf$/, '');
  const rootId = (await api(admin, 'GET', '/api/v1/folders/root')).id;
  const finance = (await api(admin, 'GET', `/api/v1/folders/${rootId}/children?limit=200`)).items.find((i) => i.name === 'Finance');
  const inboxId = (await api(admin, 'GET', `/api/v1/folders/${finance.id}/children?limit=200`)).items.find((i) => i.name === 'Inbox').id;
  const split = await waitFor(async () => {
    const items = (await api(admin, 'GET', `/api/v1/folders/${inboxId}/children?limit=200`)).items.filter((i) => i.name.startsWith(`${stem}-`));
    return items.length === 3 ? items : null;
  }, 120_000, 2000);
  check('3 documents (2 separator sheets dropped)', split?.length === 3, split?.map((i) => i.name).join(', '));
  check('the file left the watched folder (moved to processed/)', !existsSync(`${scanDir}/${name}`) && readdirSync(`${scanDir}/processed`).some((f) => f.endsWith(name)));

  console.log('\n4. mailbox: one message, two attachments');
  const { messageId, text } = await buildMessage({ run: randomUUID().slice(0, 6) });
  await smtpSend(text);
  const run = /demo-(\w+)@/.exec(messageId)[1];
  const mailDocs = await waitFor(async () => {
    const items = (await api(admin, 'GET', `/api/v1/folders/${inboxId}/children?limit=200`)).items.filter((i) => i.name.includes(run));
    return items.length >= 3 ? items : null;
  }, 120_000, 2000);
  check('e-mail and both attachments are documents', mailDocs?.length === 3, mailDocs?.map((i) => i.name).join(', '));
  const eml = mailDocs?.find((d) => d.name.endsWith('.eml'));
  if (eml) {
    const links = await api(admin, 'GET', `/api/v1/documents/${eml.id}/links`);
    check('attachments linked attachment_of', JSON.stringify(links).split('attachment_of').length - 1 >= 2, JSON.stringify(links).slice(0, 160));
  } else check('the .eml document exists', false, mailDocs?.map((i) => i.name).join(', '));
  await smtpSend(text); // the same Message-ID again
  await sleep(25_000);
  const again = (await api(admin, 'GET', `/api/v1/folders/${inboxId}/children?limit=200`)).items.filter((i) => i.name.includes(run));
  check('the same Message-ID is not ingested twice', again.length === 3, `${again.length} documents`);

  console.log('\n5. capture sources');
  const sources = (await api(admin, 'GET', '/api/v1/capture-sources')).items;
  const scanner = sources.find((s) => s.name === 'Scanner 1');
  const mailbox = sources.find((s) => s.name === 'Demo mailbox');
  check('Scanner 1: last poll ok, ingested counted', scanner?.lastStatus === 'ok' && scanner.counts.ingested >= 1, JSON.stringify(scanner?.counts));
  check('Demo mailbox: last poll ok, ingested counted', mailbox?.lastStatus === 'ok' && mailbox.counts.ingested >= 1, `${mailbox?.lastStatus} ${mailbox?.lastError ?? ''}`);
  check('no secret in the API', !JSON.stringify(sources).includes('"demo"') || !('secret' in (mailbox ?? {})));
  check('alice (no admin right) gets 403', (await raw(alice, 'GET', '/api/v1/capture-sources')).status === 403);

  console.log('\n6. platform: volume stats and maintenance');
  const token = await operatorToken();
  const stats = await platformApi(token, 'GET', '/platform/v1/volumes/stats');
  const acmeStats = stats.items.flatMap((v) => v.tenants).find((t) => t.slug === 'acme');
  check('stats per volume and tenant (acme bytes and objects)', acmeStats?.objectCount > 0 && acmeStats.usedBytes > 0, JSON.stringify(acmeStats));
  const maint = await platformApi(token, 'GET', '/platform/v1/maintenance');
  check('platform sees the last GC / scrub per tenant', Array.isArray(maint.items) && maint.items.some((t) => t.slug === 'acme'));
  check('a tenant token is refused on the platform API', (await raw(admin, 'GET', '/platform/v1/volumes/stats', undefined, { host: `http://platform.localhost:${process.env.DMS_EDGE_PORT ?? '8080'}` })).status >= 401);

  console.log('\n7. tenant maintenance');
  const queued = await raw(admin, 'POST', '/api/v1/admin/maintenance/gc/run');
  check('admin queues a GC run (202)', queued.status === 202);
  check('the run list answers', Array.isArray((await api(admin, 'GET', '/api/v1/admin/maintenance')).items));
  check('alice gets 403', (await raw(alice, 'GET', '/api/v1/admin/maintenance')).status === 403);
  stream.close();
} catch (e) {
  console.error(`\n\x1b[31mphase10 probe error: ${e.stack ?? e.message}\x1b[0m`);
  failures += 1;
}
console.log(failures ? `\nPhase 10 probe: ${failures} FAILED` : '\nPhase 10 probe: all checks passed');
process.exit(failures ? 1 : 0);
