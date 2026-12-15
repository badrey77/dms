#!/usr/bin/env node
/**
 * `pnpm demo:phase4` (T4.90): the Phase 3 stack and seed (`phase3.mjs`: reset, tenants, users, groups, Finance/HR
 * trees, "Annual report", "ACME INV-4471" with v1/v2), then the Phase 4 data through the API as alice
 * (docs/planning/phase4-interfaces.md §10):
 *
 *  - checks that alice can read "ACME INV-4471" (Finance/Invoices 2026) and "scan-receipt.png" (HR/Contracts), the
 *    two documents of demo steps 2-4;
 *  - creates the tags "q3", "paid" and "vendor-acme" and tags "Annual report" with "q3", so the tag autocomplete has
 *    suggestions in step 4.
 *
 * The "Invoice" template is NOT created: the admin builds it in the UI (step 1). With --no-reset an existing Invoice
 * template (from an earlier walkthrough) is left alone.
 *
 *   pnpm demo:phase4               full reset
 *   pnpm demo:phase4 --no-reset    keep existing data
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { api, origin, signIn } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const SEED_TAGS = ['q3', 'paid', 'vendor-acme'];

const seed = spawnSync(process.execPath, [fileURLToPath(new URL('./phase3.mjs', import.meta.url)), ...process.argv.slice(2)], { stdio: 'inherit' });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase4 failed while seeding Phase 3 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

async function childNamed(session, folderId, name, kind) {
  const page = await api(session, 'GET', `/api/v1/folders/${folderId}/children?limit=200`);
  return page.items.find((i) => i.kind === kind && i.name === name) ?? null;
}

async function path(session, names, kind) {
  let folder = await api(session, 'GET', '/api/v1/folders/root');
  for (const n of names.slice(0, -1)) {
    folder = await childNamed(session, folder.id, n, 'folder');
    if (!folder) throw new Error(`folder ${names.slice(0, -1).join('/')} not found`);
  }
  const item = await childNamed(session, folder.id, names.at(-1), kind);
  if (!item) throw new Error(`${names.join('/')} not found for ${session.username}`);
  return item;
}

try {
  step('alice signs in');
  const alice = await signIn('acme', 'alice');

  step('the documents of the demo: ACME INV-4471 and scan-receipt.png, readable by alice');
  const invoice = await path(alice, ['Finance', 'Invoices 2026', 'ACME INV-4471'], 'document');
  const receipt = await path(alice, ['HR', 'Contracts', 'scan-receipt.png'], 'document');
  const report = await path(alice, ['Finance', 'Annual report'], 'document');
  for (const d of [invoice, receipt]) {
    const m = await api(alice, 'GET', `/api/v1/documents/${d.id}/metadata`);
    console.log(`  ${d.name.padEnd(16)} ${d.id}  template: ${m.template?.name ?? '-'}  rights: ${d.rights.includes('editMeta') ? 'editMeta' : 'read only'}`);
  }

  step(`tags for the autocomplete: ${SEED_TAGS.join(', ')}`);
  for (const name of SEED_TAGS) await api(alice, 'POST', '/api/v1/tags', { name });
  const reportTags = await api(alice, 'GET', `/api/v1/documents/${report.id}/metadata`);
  const names = reportTags.tags.map((t) => t.name);
  if (!names.includes('q3')) await api(alice, 'PUT', `/api/v1/documents/${report.id}/tags`, { tags: [...names, 'q3'] });
  console.log(`  "Annual report" tagged q3`);

  const admin = await signIn('acme', 'admin');
  const templates = await api(admin, 'GET', '/api/v1/templates?status=all');
  const existing = templates.items.find((t) => t.name.toLowerCase() === 'invoice');
  if (existing) console.log(`\n  note: a template "${existing.name}" already exists (${existing.status}); step 1 will report a duplicate name`);

  console.log(`
\x1b[1;32mPhase 4 stack is seeded.\x1b[0m

ACME INV-4471:     ${origin('acme')}/documents/${invoice.id}
scan-receipt.png:  ${origin('acme')}/documents/${receipt.id}
Admin templates:   ${origin('acme')}/admin/templates

Demo checklist: docs/demo/phase-4.md
  1. admin: Admin > Templates > New "Invoice": Invoice no (text, required, regex INV-\\d+), Vendor (text),
     Date (date, required), Amount (money); move Amount above Date with the keyboard; Save; Preview
  2. alice: ACME INV-4471 > Metadata > Template: Invoice > Edit; "4471" -> inline regex error; "INV-4471", date,
     amount > Save
  3. same document in a second tab: change the amount, save; save in the first tab -> conflict dialog
  4. tags "q4" and "paid" (autocomplete suggests q3, paid, vendor-acme); link scan-receipt.png as related
  5. Metadata > History: each change with before / after and who

Automated check: pnpm demo:verify 4      Stop: pnpm demo:down`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase4 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api worker');
  process.exit(1);
}
