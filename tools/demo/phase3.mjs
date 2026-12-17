#!/usr/bin/env node
/**
 * `pnpm demo:phase3` (T3.90): the Phase 2 stack and seed (`phase2.mjs`: reset, tenants, users, groups, Finance/HR
 * trees and documents), then the Phase 3 data, through the API as alice (docs/planning/phase3-interfaces.md §6):
 *
 *  - tools/demo/fixtures/annual-report-120p.pdf (120 pages of text, "revenue" 14 times on 12 pages) ingested into
 *    Finance and renamed "Annual report";
 *  - invoice-acme.pdf in Finance/Invoices 2026 renamed "ACME INV-4471" and given a v2 (invoice-acme-v2.pdf, the
 *    corrected total) through checkout + upload + check-in, so step 5 can restore v1 as v3.
 *
 *   pnpm demo:phase3               full reset
 *   pnpm demo:phase3 --no-reset    keep existing data (each step is skipped when already done)
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ANNUAL_REPORT_PAGES, ANNUAL_REPORT_REVENUE_PAGES, annualReport } from './fixtures/generate.mjs';
import { api, ingestFile, origin, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const ANNUAL_REPORT_NAME = 'Annual report';
const INVOICE_NAME = 'ACME INV-4471';

const seed = spawnSync(process.execPath, [fileURLToPath(new URL('./phase2.mjs', import.meta.url)), ...process.argv.slice(2)], { stdio: 'inherit' });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase3 failed while seeding Phase 2 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

async function childNamed(session, folderId, name, kind) {
  const page = await api(session, 'GET', `/api/v1/folders/${folderId}/children?limit=200`);
  return page.items.find((i) => i.kind === kind && i.name === name) ?? null;
}

async function rename(session, documentId, name) {
  const r = await raw(session, 'GET', `/api/v1/documents/${documentId}`);
  if (r.json.name === name) return r.json;
  return api(session, 'PATCH', `/api/v1/documents/${documentId}`, { name }, { headers: { 'If-Match': r.headers.etag } });
}

/** Check-in of a new file the way the web app does it: checkout, POST /uploads, PUT to the presigned URL, complete, check-in. */
async function checkinFile(session, documentId, filename, bytes, contentType, comment) {
  await api(session, 'POST', `/api/v1/documents/${documentId}/checkout`);
  const up = await api(session, 'POST', '/api/v1/uploads', { filename, size: bytes.length, contentType }, { headers: { 'Idempotency-Key': randomUUID() } });
  if (up.target.kind !== 'single') throw new Error(`expected a single-PUT upload target, got ${up.target.kind}`);
  // Docker Desktop's port forwarding on Windows now and then resets a fresh connection (ECONNRESET): retry the PUT.
  let put;
  for (let attempt = 1; ; attempt++) {
    try {
      put = await fetch(up.target.request.url, { method: 'PUT', headers: up.target.request.headers, body: bytes });
      break;
    } catch (e) {
      if (attempt >= 4) throw e;
      console.log(`  presigned PUT: ${e.cause?.code ?? e.message}, retrying`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  if (!put.ok) throw new Error(`presigned PUT -> ${put.status} ${await put.text()}`);
  await api(session, 'POST', `/api/v1/uploads/${up.id}/complete`, {});
  const doc = await raw(session, 'GET', `/api/v1/documents/${documentId}`);
  const job = await api(session, 'POST', `/api/v1/documents/${documentId}/checkin`, { uploadId: up.id, comment }, {
    headers: { 'If-Match': doc.headers.etag, 'Idempotency-Key': randomUUID() },
    expect: [202],
  });
  await waitForIngest(session, job.ingestJobId);
}

try {
  step('alice signs in');
  const alice = await signIn('acme', 'alice');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = await childNamed(alice, root.id, 'Finance', 'folder');
  if (!finance) throw new Error('Finance folder not found (did demo:phase2 seed it?)');
  const invoices = await childNamed(alice, finance.id, 'Invoices 2026', 'folder');
  if (!invoices) throw new Error('Finance/Invoices 2026 not found');

  step(`"${ANNUAL_REPORT_NAME}" (${ANNUAL_REPORT_PAGES} pages) in Finance, through the ingest pipeline`);
  const { revenueHits } = annualReport();
  let report = await childNamed(alice, finance.id, ANNUAL_REPORT_NAME, 'document');
  if (!report) {
    const job = await ingestFile(alice, finance.id, 'annual-report-120p.pdf', readFileSync(`${fixtures}annual-report-120p.pdf`), 'application/pdf');
    const done = await waitForIngest(alice, job.id, 300_000);
    report = await rename(alice, done.documentId, ANNUAL_REPORT_NAME);
  }
  const reportDoc = await api(alice, 'GET', `/api/v1/documents/${report.id}`);
  console.log(`  ${ANNUAL_REPORT_NAME}: ${report.id}, ${reportDoc.currentVersion?.pageCount ?? '?'} pages, "revenue" x${revenueHits} on pages ${ANNUAL_REPORT_REVENUE_PAGES.join(', ')}`);

  step(`"${INVOICE_NAME}" with v1 (invoice-acme.pdf) and v2 (invoice-acme-v2.pdf, corrected total)`);
  const invoice = (await childNamed(alice, invoices.id, INVOICE_NAME, 'document')) ?? (await childNamed(alice, invoices.id, 'invoice-acme.pdf', 'document'));
  if (!invoice) throw new Error('invoice-acme.pdf not found in Finance/Invoices 2026');
  await rename(alice, invoice.id, INVOICE_NAME);
  let inv = await api(alice, 'GET', `/api/v1/documents/${invoice.id}`);
  if ((inv.currentVersion?.versionNo ?? 0) < 2) {
    await checkinFile(alice, invoice.id, 'invoice-acme-v2.pdf', readFileSync(`${fixtures}invoice-acme-v2.pdf`), 'application/pdf', 'Corrected total (support plan line)');
    inv = await api(alice, 'GET', `/api/v1/documents/${invoice.id}`);
  }
  if (inv.lock) await api(alice, 'DELETE', `/api/v1/documents/${invoice.id}/checkout`);
  console.log(`  ${INVOICE_NAME}: ${invoice.id}, current v${inv.currentVersion.versionNo}`);

  console.log(`
\x1b[1;32mPhase 3 stack is seeded.\x1b[0m

Annual report:  ${origin('acme')}/documents/${report.id}
ACME INV-4471:  ${origin('acme')}/documents/${invoice.id}

Demo checklist: docs/demo/phase-3.md (log in as alice / demo)
  2. open "${ANNUAL_REPORT_NAME}" (${ANNUAL_REPORT_PAGES} pages): page 1 < 1.5 s, smooth scroll to page 100
  3. view Text, then Both; Find "revenue" -> "1 of ${revenueHits}", Enter moves to the next hit
  4. Download > Original -> Activity shows "downloaded"
  5. ${INVOICE_NAME} > Versions > v1 > Restore as new version -> v3 (content = v1)
  6. check out a document, Home -> "Recently viewed" and "Checked out by me"
  7. Avatar > Preferences > Density: Compact -> app-wide without reload; persists after logout/login

Automated check: pnpm demo:verify 3      Stop: pnpm demo:down`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase3 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api worker');
  process.exit(1);
}
