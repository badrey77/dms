#!/usr/bin/env node
/**
 * `pnpm demo:phase6` (T6.90): the Phase 5 stack and seed (`phase5.mjs` → phase4 → phase3 → phase2: tenants, users,
 * groups, Finance/HR trees, "ACME INV-4471" with v1 and v2, search index), then the Phase 6 data through the API
 * (docs/planning/phase6-interfaces.md §9):
 *
 *  - "ACME INV-4471" has v1 and v2 (compare, step 4) and readable page text with "Total" and an IBAN (steps 1 and 3);
 *    alice holds ANNOTATE and REDACT on it (Finance owner; a document ACL entry is added when she does not);
 *  - the default stamps APPROVED, REJECTED, PAID and CONFIDENTIAL exist (seeded by the migration; created through the
 *    admin API when a tenant predates it);
 *  - "Finance / To file" holds at least 3 documents alice can move, and "Finance / Archive 2026" is the target
 *    folder of the bulk Move step.
 *
 *   pnpm demo:phase6               full reset
 *   pnpm demo:phase6 --no-reset    keep existing data (seeding skips what exists)
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makePdf } from './fixtures/generate.mjs';
import { PRESET, api, ingestFile, origin, raw, setAcl, signIn, waitForIngest } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const INVOICE_NAME = 'ACME INV-4471';
const TO_FILE = 'To file';
const ARCHIVE = 'Archive 2026';
const STAMPS = [
  ['APPROVED', '#1f8a4c'],
  ['REJECTED', '#c0392b'],
  ['PAID', '#2563eb'],
  ['CONFIDENTIAL', '#b45309'],
];

const seed = spawnSync(process.execPath, [fileURLToPath(new URL('./phase5.mjs', import.meta.url)), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' },
});
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase6 failed while seeding Phase 5 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

const children = async (session, folderId) => (await api(session, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items;
const childFolder = async (session, parentId, name) => (await children(session, parentId)).find((i) => i.kind === 'folder' && i.name === name) ?? null;

try {
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = await childFolder(alice, root.id, 'Finance');
  const invoices = finance && (await childFolder(alice, finance.id, 'Invoices 2026'));
  if (!invoices) throw new Error('Finance / Invoices 2026 not found (Phase 2 seed)');

  step(`"${INVOICE_NAME}": v1 and v2, rights of alice, page text with "Total" and an IBAN`);
  const inv = (await children(alice, invoices.id)).find((i) => i.kind === 'document' && i.name === INVOICE_NAME);
  if (!inv) throw new Error(`${INVOICE_NAME} not found (Phase 3 seed)`);
  const versions = await api(alice, 'GET', `/api/v1/documents/${inv.id}/versions`);
  if (versions.items.length < 2) throw new Error(`${INVOICE_NAME} has ${versions.items.length} version(s): the Phase 3 seed adds v2 (run pnpm demo:phase3)`);
  let doc = await api(alice, 'GET', `/api/v1/documents/${inv.id}`);
  const missing = ['annotate', 'redact'].filter((r) => !doc.rights.includes(r));
  if (missing.length) {
    console.log(`  alice lacks ${missing.join(', ')}: adding an Editor entry for her on the document`);
    const acl = await api(alice, 'GET', `/api/v1/documents/${inv.id}/acl`);
    const me = (await api(alice, 'GET', '/api/v1/me')).user;
    await setAcl(alice, 'documents', inv.id, [
      ...acl.entries.filter((e) => !(e.principal.type === 'user' && e.principal.id === me.id)).map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
      { principalType: 'user', principalId: me.id, rights: PRESET.editor },
    ]);
    doc = await api(alice, 'GET', `/api/v1/documents/${inv.id}`);
  }
  console.log(`  ${inv.id}: v${doc.currentVersion.versionNo} current, ${doc.currentVersion.pageCount} pages, alice rights: ${['annotate', 'redact'].map((r) => `${r}=${doc.rights.includes(r)}`).join(' ')}`);
  const text = { total: false, iban: false };
  const until = Date.now() + 180_000;
  for (;;) {
    for (let page = 1; page <= doc.currentVersion.pageCount; page += 1) {
      const r = await raw(alice, 'GET', `/api/v1/documents/${inv.id}/pages/${page}/text`);
      if (r.status !== 200) continue;
      text.total ||= /total/i.test(r.json.text);
      text.iban ||= /IBAN\s+FR76/.test(r.json.text);
    }
    if ((text.total && text.iban) || Date.now() > until) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (!text.total || !text.iban) throw new Error(`page text of ${INVOICE_NAME} is not readable yet (Total: ${text.total}, IBAN: ${text.iban}): is the worker running?`);
  console.log('  page text contains "Total" and the IBAN');

  step('stamp catalogue (APPROVED, REJECTED, PAID, CONFIDENTIAL)');
  let stamps = (await api(alice, 'GET', '/api/v1/stamps')).items;
  for (const [label, color] of STAMPS) {
    if (!stamps.some((s) => s.label === label)) {
      await api(admin, 'POST', '/api/v1/stamps', { label, color });
      console.log(`  created ${label}`);
    }
  }
  stamps = (await api(alice, 'GET', '/api/v1/stamps')).items;
  console.log(`  ${stamps.map((s) => s.label).join(', ')}`);

  step(`"${ARCHIVE}" (move target) and at least 3 documents to move in "${TO_FILE}"`);
  const archive = (await childFolder(alice, finance.id, ARCHIVE)) ?? (await api(alice, 'POST', '/api/v1/folders', { parentId: finance.id, name: ARCHIVE }));
  const toFile = (await childFolder(alice, finance.id, TO_FILE)) ?? (await api(alice, 'POST', '/api/v1/folders', { parentId: finance.id, name: TO_FILE }));
  const have = (await children(alice, toFile.id)).filter((i) => i.kind === 'document').length;
  const stamp = Date.now().toString(36);
  for (let i = have; i < 3; i += 1) {
    const name = `Supplier note ${stamp}-${i + 1}.pdf`;
    const job = await ingestFile(alice, toFile.id, name, makePdf([[`Supplier note ${i + 1}`, 'To be filed in the 2026 archive.', `Reference ${stamp}-${i + 1}`]], { compress: true }), 'application/pdf');
    await waitForIngest(alice, job.id, 300_000);
  }
  const movable = (await children(alice, toFile.id)).filter((i) => i.kind === 'document');
  console.log(`  ${toFile.id}: ${movable.length} documents; target ${archive.id}`);

  if (!process.env.DMS_DEMO_SKIP_CHECKLIST) {
    console.log(`
\x1b[1;32mPhase 6 stack is seeded.\x1b[0m

Document:          ${origin('acme')}/documents/${inv.id}
Browse "To file":  ${origin('acme')}/folders/${toFile.id}

Demo checklist: docs/demo/phase-6.md
  1. alice: open ACME INV-4471 -> Text view: select "Total" -> Highlight selection; add a sticky note "check VAT"; add the stamp APPROVED
  2. Annotations tab: focus each item with the keyboard; edit the note; delete the stamp; Show: notes off and on
  3. Redact tool: draw a box over the IBAN -> hatched "pending" mark; the panel says redactions are applied in a later release
  4. Versions -> Compare v1 and v2: side-by-side pages, synced scrolling
  5. Browse "To file": select 3 documents -> Move to... -> "Archive 2026": one progress toast, then all 3 move; per-item results list failures

Automated check: pnpm demo:verify 6      Stop: pnpm demo:down`);
  }
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase6 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api worker');
  process.exit(1);
}
