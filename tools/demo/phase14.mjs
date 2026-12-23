#!/usr/bin/env node
/**
 * `pnpm demo:phase14` (T14.90): the Phase 13 stack and seed (`phase13.mjs` -> ... -> phase0), then the Phase 14 prerequisites
 * (docs/planning/phase14-interfaces.md):
 *
 *  - rita is the records manager: the system role "Records manager" (retention schedules, legal holds) and the owner preset
 *    (which includes manageRecords) on Finance / Invoices 2026;
 *  - rita can read Finance (a viewer entry), so Browse and the legal hold folder picker reach Finance / Invoices 2026;
 *  - the folder Finance / Invoices 2026, with the ACL of Finance plus rita (owner) and alice (editor, so she can try to delete);
 *  - four invoices INV-2601 .. INV-2604 in it (850,00), generated like the Phase 12 fixture, filed and Active (the invoice approval that
 *    starts on filing is approved by alice: a document in a workflow cannot be declared a record, and a cancelled run leaves it filed).
 *
 * Nothing else is created: the demo creates the schedule INV-7Y, assigns it to the Invoice template, declares a record and creates
 * the hold "Case 2026-17" itself (docs/demo/phase-14.md). Running the script again keeps whatever the demo created.
 *
 *   pnpm demo:phase14               full reset
 *   pnpm demo:phase14 --no-reset    keep existing data
 *   pnpm demo:phase14 --only        only the Phase 14 setup on an already seeded stack
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PRESET, api, ingestFile, raw, setAcl, signIn, waitForIngest } from './session.mjs';
import { acmeInvoice } from './fixtures/make-phase12-fixtures.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kids = async (s, id) => (await api(s, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;

/** The folder `Finance` under the root. */
export async function financeFolder(admin) {
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const finance = (await kids(admin, root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  if (!finance) throw new Error('Finance folder missing (run pnpm demo:phase9 first)');
  return finance;
}

/** rita gets the Records manager role (it replaces her roles: she has none in the demo). Idempotent. */
export async function makeRecordsManager(admin, rita) {
  const roles = await api(admin, 'GET', '/api/v1/roles');
  const role = roles.items.find((r) => r.key === 'records-manager');
  if (!role) throw new Error('system role records-manager missing');
  const ritaId = rita.me.user.id;
  const user = await api(admin, 'GET', `/api/v1/users/${ritaId}`);
  const have = (user.roles ?? []).map((r) => r.id);
  if (!have.includes(role.id)) await api(admin, 'PUT', `/api/v1/users/${ritaId}/roles`, { roleIds: [...new Set([...have, role.id])] });
  return role;
}

/** rita gets a viewer entry on Finance (added once, other entries kept), so she can browse to the records folder. */
export async function ritaReadsFinance(admin, finance, ritaId) {
  const acl = await api(admin, 'GET', `/api/v1/folders/${finance.id}/acl`);
  const entries = acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
  if (entries.some((e) => e.principalType === 'user' && e.principalId === ritaId)) return;
  entries.push({ principalType: 'user', principalId: ritaId, rights: PRESET.viewer });
  await setAcl(admin, 'folders', finance.id, entries);
}

/**
 * The folder `name` under `parent` with the ACL of Finance, rita as owner and alice as editor. Idempotent: existing entries are kept,
 * missing ones are added.
 */
export async function recordsFolder(admin, parent, name, aliceId, ritaId) {
  let folder = (await kids(admin, parent.id)).find((i) => i.kind === 'folder' && i.name === name);
  if (!folder) folder = await api(admin, 'POST', '/api/v1/folders', { parentId: parent.id, name });
  const base = await api(admin, 'GET', `/api/v1/folders/${parent.id}/acl`);
  const entries = base.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
  const own = await api(admin, 'GET', `/api/v1/folders/${folder.id}/acl`);
  for (const e of own.entries) {
    if (!entries.some((x) => x.principalType === e.principal.type && x.principalId === e.principal.id)) entries.push({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights });
  }
  const want = [
    { principalType: 'user', principalId: ritaId, rights: PRESET.owner },
    { principalType: 'user', principalId: aliceId, rights: PRESET.editor },
    { principalType: 'user', principalId: admin.me.user.id, rights: PRESET.owner },
  ];
  let changed = own.inherited !== false || own.entries.length === 0;
  for (const w of want) {
    const at = entries.findIndex((x) => x.principalType === w.principalType && x.principalId === w.principalId);
    if (at < 0) {
      entries.push(w);
      changed = true;
    } else if (JSON.stringify([...entries[at].rights].sort()) !== JSON.stringify([...w.rights].sort()) && w.principalId === ritaId) {
      entries[at] = w;
      changed = true;
    }
  }
  if (changed) await setAcl(admin, 'folders', folder.id, entries);
  return folder;
}

/** Sessions of the invoice approvers (Phase 12: AP clerks = alice reviews; maria approves amounts over 1000), signed in once. */
let approvers;
async function approverSessions() {
  approvers ??= { alice: await signIn('acme', 'alice'), maria: await signIn('acme', 'maria') };
  return approvers;
}

/**
 * Approves the open tasks of the document's invoice approval (review by alice, manager step by maria). Cancelling would not do:
 * a cancelled or rejected run puts the document back to `filed`, and only an approved run (or filing without one) makes it Active.
 */
async function approveInvoice(id) {
  const { alice, maria } = await approverSessions();
  let acted = false;
  for (const s of [alice, maria]) {
    const open = (await api(s, 'GET', `/api/v1/tasks?view=all&status=open&documentId=${id}&limit=20`)).items;
    for (const t of open) {
      if (t.canClaim && !t.canComplete) await raw(s, 'POST', `/api/v1/tasks/${t.id}/claim`);
      const r = await raw(s, 'POST', `/api/v1/tasks/${t.id}/complete`, { outcome: 'approve', comment: 'demo seed: approved for the records demo' });
      if (r.status === 409 || r.status === 403) {
        await raw(s, 'POST', `/api/v1/tasks/${t.id}/claim`);
        acted = (await raw(s, 'POST', `/api/v1/tasks/${t.id}/complete`, { outcome: 'approve', comment: 'demo seed: approved for the records demo' })).status === 200 || acted;
      } else acted = r.status === 200 || acted;
    }
  }
  return acted;
}

/**
 * An invoice `no` in `folder`: generated, ingested, filed; the invoice approval that starts on filing is approved (alice, then maria
 * when the amount is over 1000), so the document becomes Active. A document left `filed` (e.g. its run was cancelled) gets a new run,
 * approved the same way. Reuses an existing document of that name. Returns the document id.
 */
export async function activeInvoice(admin, folder, no, { total = '850,00' } = {}) {
  const named = new RegExp(`${no}(?![\\d-])`);
  let doc = (await kids(admin, folder.id)).find((i) => i.kind === 'document' && named.test(String(i.name)));
  if (!doc) {
    const bytes = Buffer.from(await acmeInvoice({ no, total, stamp: ` ${Date.now()}` }));
    const job = await waitForIngest(admin, (await ingestFile(admin, folder.id, `invoice ${no}.pdf`, bytes, 'application/pdf')).id, 240_000);
    if (!job.documentId) throw new Error(`the invoice ${no} did not file`);
    doc = { id: job.documentId };
  }
  const id = doc.id;
  const until = Date.now() + 90_000;
  let restarted = false;
  for (;;) {
    const d = await api(admin, 'GET', `/api/v1/documents/${id}`);
    if (d.folderId !== folder.id && d.status !== 'trashed') {
      await api(admin, 'POST', `/api/v1/documents/${id}/move`, { targetFolderId: folder.id }, { headers: { 'If-Match': `W/"${d.rowVersion}"` } });
      continue;
    }
    if (d.status === 'active' || d.status === 'retained') return id;
    if (d.status === 'in_workflow') await approveInvoice(id);
    else if (d.status === 'filed' && !restarted && Date.now() > until - 80_000) {
      // Still filed 10 s after filing: no run started (or it was cancelled). Start one and approve it.
      const r = await raw(admin, 'POST', `/api/v1/documents/${id}/workflows`, { definitionKey: 'invoice-approval' });
      restarted = true;
      if (r.status >= 400) throw new Error(`the invoice ${no} stays filed and no approval could start (${r.status} ${r.json?.code ?? ''})`);
    }
    if (Date.now() > until) throw new Error(`the invoice ${no} is ${d.status} after 90 s, not active`);
    await sleep(1000);
  }
}

if (isMain) {
  const only = process.argv.includes('--only');
  const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase13.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
  if (seed.status !== 0) {
    console.error('\n\x1b[31mdemo:phase14 failed while seeding Phase 13 (see above).\x1b[0m');
    process.exit(seed.status ?? 1);
  }
  try {
    step('Phase 14 seed: rita the records manager, Finance / Invoices 2026 with four active invoices');
    const admin = await signIn('acme', 'admin');
    const alice = await signIn('acme', 'alice');
    const rita = await signIn('acme', 'rita');
    const role = await makeRecordsManager(admin, rita);
    console.log(`  rita: role "${role.name}" (retention schedules, legal holds)`);
    const finance = await financeFolder(admin);
    await ritaReadsFinance(admin, finance, rita.me.user.id);
    const folder = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
    console.log(`  folder Finance / Invoices 2026: ${folder.id} (Finance ACL, rita owner with manageRecords, alice editor; rita viewer on Finance)`);
    const docs = [];
    for (const no of ['INV-2601', 'INV-2602', 'INV-2603', 'INV-2604']) {
      docs.push({ no, id: await activeInvoice(admin, folder, no) });
      console.log(`  invoice ${no}: ${docs[docs.length - 1].id} (active)`);
    }
    const rita2 = await signIn('acme', 'rita');
    const sees = (await raw(rita2, 'GET', `/api/v1/documents/${docs[0].id}/records`)).status;
    if (sees !== 200) console.log(`  \x1b[33mwarning: rita cannot open the Records tab data of ${docs[0].no} (status ${sees}); check her ACL on the folder\x1b[0m`);
    console.log(`
\x1b[1mPhase 14 demo, facts for the steps (docs/demo/phase-14.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      rita / demo (records manager), alice / demo (clerk), admin / demo
  Folder              Finance / Invoices 2026   (INV-2601 .. INV-2604, Active)
  Not created         the schedule INV-7Y and the hold "Case 2026-17": the demo creates them (steps 1 and 3)
  API                 GET /api/v1/retention-schedules, /api/v1/legal-holds (rita), GET /api/v1/documents/{id}/records
  Then                pnpm demo:verify 14   (automated version: it uses its own folder, schedule and hold and cleans up)
`);
  } catch (e) {
    console.error(`\n\x1b[31mdemo:phase14 failed: ${e.message}\x1b[0m`);
    process.exit(1);
  }
}
