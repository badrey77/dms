#!/usr/bin/env node
/**
 * `pnpm demo:phase5` (T5.90): the Phase 4 stack and seed (`phase4.mjs` → phase3 → phase2: tenants, users, groups,
 * Finance/HR trees, "ACME INV-4471", "Annual report", tags), then the Phase 5 data through the API
 * (docs/planning/phase5-interfaces.md §10):
 *
 *  - the "Invoice" template (Invoice no, Vendor, Date, Amount EUR, Paid) when it does not exist yet;
 *  - "ACME INV-4471" gets Invoice metadata (Vendor "Acme SA", 1,240.00 EUR, paid) and is shared with bob
 *    (document ACL: bob Viewer) — the one Finance document bob can find;
 *  - ~300 documents through the ingest pipeline: invoices of several vendors in Finance / Invoices 2026 (template,
 *    vendor, amount, tags "paid"/"unpaid"), reports in Finance, HR letters in HR / Contracts, and
 *    "Acme Corporation - framework contract" for the fuzzy step (`acmee~`);
 *  - "HR / Private" whose ACL is only bob (Owner): the Administrator role is NOT in it (take-ownership step), with
 *    "Salary review 2026 - confidential" uploaded by bob;
 *  - a saved search "Unpaid invoices" by alice, shared with the group finance (maria runs it with her rights).
 *
 *   pnpm demo:phase5               full reset
 *   pnpm demo:phase5 --no-reset    keep existing data (seeding skips what exists)
 *   DMS_DEMO_DOCS=120 pnpm demo:phase5   fewer generated documents (default 290)
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makePdf } from './fixtures/generate.mjs';
import { PRESET, api, ingestFile, origin, setAcl, signIn, waitForIngest } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const GENERATED = Number(process.env.DMS_DEMO_DOCS ?? 290);
const VENDORS = ['Acme SA', 'Globex', 'Initech SA', 'Umbrella Ltd', 'Stark Industries', 'Wayne Enterprises'];
const TOPICS = ['budget', 'forecast', 'audit', 'treasury', 'payroll', 'procurement', 'revenue', 'compliance'];
const CONCURRENCY = 6;

const seed = spawnSync(process.execPath, [fileURLToPath(new URL('./phase4.mjs', import.meta.url)), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' },
});
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase5 failed while seeding Phase 4 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

async function children(session, folderId) {
  return (await api(session, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items;
}
async function folderAt(session, names) {
  let f = await api(session, 'GET', '/api/v1/folders/root');
  for (const n of names) {
    const next = (await children(session, f.id)).find((i) => i.kind === 'folder' && i.name === n);
    if (!next) throw new Error(`folder ${names.join('/')} not found for ${session.username}`);
    f = next;
  }
  return f;
}
async function docIn(session, folderId, name) {
  return (await children(session, folderId)).find((i) => i.kind === 'document' && i.name === name) ?? null;
}

/** Ingest `files` ({folderId, name, lines}) CONCURRENCY at a time; returns name → document id. */
async function ingestAll(session, files) {
  const out = {};
  let done = 0;
  const queue = [...files];
  async function worker() {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const job = await ingestFile(session, f.folderId, f.name, makePdf([f.lines], { compress: true }), 'application/pdf');
      out[f.name] = (await waitForIngest(session, job.id, 300_000)).documentId;
      done += 1;
      if (done % 25 === 0 || done === files.length) process.stdout.write(`  ${done}/${files.length}\n`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return out;
}

async function setInvoice(session, docId, templateId, values, tags) {
  let meta = await api(session, 'GET', `/api/v1/documents/${docId}/metadata`);
  if (meta.template?.id !== templateId) {
    meta = await api(session, 'PUT', `/api/v1/documents/${docId}/template`, { templateId }, { headers: { 'If-Match': `W/"${meta.metadataVersion}"` } });
  }
  await api(session, 'PUT', `/api/v1/documents/${docId}/metadata`, { values }, { headers: { 'If-Match': `W/"${meta.metadataVersion}"` } });
  await api(session, 'PUT', `/api/v1/documents/${docId}/tags`, { tags });
}

try {
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const bob = await signIn('acme', 'bob');

  step('the "Invoice" template');
  const templates = await api(admin, 'GET', '/api/v1/templates?status=all&limit=50');
  let invoice = templates.items.find((t) => t.key === 'invoice' || t.name.toLowerCase() === 'invoice');
  if (!invoice) {
    invoice = await api(admin, 'POST', '/api/v1/templates', {
      name: 'Invoice',
      fields: [
        { label: 'Invoice no', type: 'text' },
        { label: 'Vendor', type: 'text' },
        { label: 'Date', type: 'date' },
        { label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } },
        { label: 'Paid', type: 'boolean' },
      ],
    });
    console.log(`  created ${invoice.id}`);
  } else console.log(`  exists (${invoice.status}) ${invoice.id}`);
  const fieldKeys = new Set((await api(admin, 'GET', `/api/v1/templates/${invoice.id}`)).fields.filter((f) => !f.retired).map((f) => f.key));
  const pick = (values) => Object.fromEntries(Object.entries(values).filter(([k]) => fieldKeys.has(k)));

  const invoices = await folderAt(alice, ['Finance', 'Invoices 2026']);
  const finance = await folderAt(alice, ['Finance']);
  const contracts = await folderAt(alice, ['HR', 'Contracts']);
  const hr = await folderAt(admin, ['HR']);

  step('ACME INV-4471: Invoice metadata, tag "paid", shared with bob (document ACL: bob Viewer)');
  const inv = await docIn(alice, invoices.id, 'ACME INV-4471');
  if (!inv) throw new Error('ACME INV-4471 not found (Phase 3 seed)');
  await setInvoice(alice, inv.id, invoice.id, pick({ invoice_no: 'INV-4471', vendor: 'Acme SA', date: '2026-11-30', amount: 1240, paid: true }), ['paid', 'q4']);
  const acl = await api(alice, 'GET', `/api/v1/documents/${inv.id}/acl`);
  const bobMe = (await api(bob, 'GET', '/api/v1/me')).user;
  if (!acl.entries.some((e) => e.principal.type === 'user' && e.principal.id === bobMe.id)) {
    await setAcl(alice, 'documents', inv.id, [
      ...acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
      { principalType: 'user', principalId: bobMe.id, rights: PRESET.viewer },
    ]);
  }
  console.log(`  ${inv.id}`);

  step('HR / Private: only bob (the Administrator role is not in the ACL)');
  let priv = (await children(admin, hr.id)).find((i) => i.kind === 'folder' && i.name === 'Private');
  if (!priv) {
    priv = await api(admin, 'POST', '/api/v1/folders', { parentId: hr.id, name: 'Private' });
    await setAcl(admin, 'folders', priv.id, [{ principalType: 'user', principalId: bobMe.id, rights: PRESET.owner }]);
  }
  const secretName = 'Salary review 2026 - confidential.pdf';
  if (!(await docIn(bob, priv.id, secretName).catch(() => null))) {
    await ingestAll(bob, [{ folderId: priv.id, name: secretName, lines: ['Salary review 2026 - confidential', 'Zorgon bonus grid for the leadership team', 'Do not distribute.'] }]);
  }
  console.log(`  ${priv.id}`);

  step(`~${GENERATED + 2} documents through the ingest pipeline (invoices, reports, HR letters)`);
  const existing = new Set([...(await children(alice, invoices.id)), ...(await children(alice, finance.id)), ...(await children(alice, contracts.id))].map((i) => i.name));
  const files = [{ folderId: finance.id, name: 'Acme Corporation - framework contract.pdf', lines: ['Acme Corporation - framework contract', 'Master services agreement between Acme Corporation and Acme Corp.', 'Term: 36 months.'] }];
  const invoiceMeta = {};
  for (let i = 0; i < GENERATED; i += 1) {
    const kind = i % 3;
    if (kind === 0) {
      const vendor = VENDORS[i % VENDORS.length];
      const no = `INV-${5000 + i}`;
      const amount = 200 + ((i * 137) % 9800);
      const name = `${vendor} ${no}.pdf`;
      // Paid and unpaid alternate within every vendor (the "paid" facet narrows `vendor:"Acme SA"` in step 2).
      const paid = (i / 3) % 4 < 2;
      invoiceMeta[name] = { values: pick({ invoice_no: no, vendor, date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`, amount, paid }), tags: [paid ? 'paid' : 'unpaid'] };
      files.push({ folderId: invoices.id, name, lines: [`${vendor} - Invoice ${no}`, `Total due: ${amount}.00 EUR`, `Vendor: ${vendor}`] });
    } else if (kind === 1) {
      const topic = TOPICS[i % TOPICS.length];
      files.push({ folderId: finance.id, name: `Report ${String(i).padStart(3, '0')} - ${topic}.pdf`, lines: [`Finance report ${i}: ${topic}`, `This report covers ${topic} for the period.`, 'Prepared by the finance team.'] });
    } else {
      files.push({ folderId: contracts.id, name: `HR letter ${String(i).padStart(3, '0')}.pdf`, lines: [`HR letter ${i}`, 'Employment confirmation and onboarding checklist.', 'Human resources department.'] });
    }
  }
  const todo = files.filter((f) => !existing.has(f.name));
  console.log(`  ${files.length - todo.length} already there, ${todo.length} to ingest`);
  const created = await ingestAll(alice, todo);

  step('Invoice metadata and tags on the generated invoices');
  let n = 0;
  for (const [name, m] of Object.entries(invoiceMeta)) {
    const id = created[name] ?? (await docIn(alice, invoices.id, name))?.id;
    if (!id) continue;
    const cur = await api(alice, 'GET', `/api/v1/documents/${id}/metadata`);
    if (cur.template?.id === invoice.id && cur.tags?.length) continue;
    await setInvoice(alice, id, invoice.id, m.values, m.tags);
    n += 1;
  }
  console.log(`  ${n} invoices updated`);

  step('role "Member" (no system permission) for the invitation step');
  const roles = await api(admin, 'GET', '/api/v1/roles');
  if (!roles.items.some((r) => r.name === 'Member')) await api(admin, 'POST', '/api/v1/roles', { key: 'member', name: 'Member', description: 'Regular user (no system permission)', permissions: [] });

  step('saved search "Unpaid invoices" (alice), shared with the group finance');
  const groups = await api(admin, 'GET', '/api/v1/groups?limit=100');
  const financeGroup = groups.items.find((g) => g.name === 'finance');
  const saved = await api(alice, 'GET', '/api/v1/saved-searches?scope=mine');
  if (!saved.items.some((s) => s.name === 'Unpaid invoices')) {
    await api(alice, 'POST', '/api/v1/saved-searches', {
      name: 'Unpaid invoices',
      query: { q: 'tag:unpaid', filters: { template: [invoice.id] }, sort: '-modified' },
      sharedWith: financeGroup ? [{ principalType: 'group', principalId: financeGroup.id }] : [],
    });
  }

  step('search index: wait until every document is searchable (live indexing through the outbox)');
  const until = Date.now() + 120_000;
  let total = 0;
  for (;;) {
    total = (await api(alice, 'GET', '/api/v1/search?q=&limit=1&facets=false')).totalEstimate;
    const acme = (await api(alice, 'GET', `/api/v1/search?q=${encodeURIComponent('vendor:"Acme SA"')}&limit=1&facets=false`)).totalEstimate;
    if (total >= files.length && acme >= 1) break;
    if (Date.now() > until) {
      console.log(`  only ${total} searchable after 2 min: queuing a full reindex`);
      await api(admin, 'POST', '/api/v1/admin/search/reindex', {});
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`  alice can find ${total} documents`);

  if (!process.env.DMS_DEMO_SKIP_CHECKLIST) {
    console.log(`
\x1b[1;32mPhase 5 stack is seeded.\x1b[0m

Search:            ${origin('acme')}/search
Admin folders:     ${origin('acme')}/admin/folders
Mailpit (emails):  http://localhost:8025

Demo checklist: docs/demo/phase-5.md
  1. maria: search "invoice" -> results with highlights and facets (Type, Tags, Modified); filter Tags: paid
  2. maria: vendor:"Acme SA" amount:[1000 TO 5000] -> ACME INV-4471; open it on the hit page
  3. maria: acmee~ -> Acme documents (fuzzy); save as "Acme (fuzzy)"; open "Unpaid invoices" (shared by alice)
  4. bob: search "acme" -> only ACME INV-4471 (shared with him), never the other Finance documents
  5. alice: rename a document; search the new name within seconds
  6. admin: Admin > Users > Invite "nina@acme.test" (group finance) -> email in Mailpit -> set password -> sign in
  7. admin: Admin > Folders -> HR / Private (not readable) -> Take ownership with a reason -> now readable; audit

Automated check: pnpm demo:verify 5      Stop: pnpm demo:down`);
  }
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase5 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api worker');
  process.exit(1);
}
