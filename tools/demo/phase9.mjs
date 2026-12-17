#!/usr/bin/env node
/**
 * `pnpm demo:phase9` (T9.90): the Phase 8 stack and seed (`phase8.mjs` -> ... -> phase0), then the Phase 9 prerequisites
 * (docs/planning/phase9-interfaces.md):
 *
 *  - the folder "Invoice inbox" under Finance, and the template "Invoice" (key `invoice`) with classification rules
 *    (keywords "invoice" and "total", source mapping from the inbox folder) and extraction hints on its four fields
 *    (invoice no, vendor, date, amount); idempotent, so the script can run again;
 *  - the committed fixtures exist: tools/demo/fixtures/invoices/invoice-1..4.png (clean) and invoice-5-degraded.png
 *    (faint vendor line: OCR confidence below the threshold, so the document waits in review);
 *  - user `ivan` (indexer) holds review.process and sees the review queue.
 *
 *   pnpm demo:phase9               full reset
 *   pnpm demo:phase9 --no-reset    keep existing data
 *   pnpm demo:phase9 --only        only the Phase 9 setup on an already seeded stack (folder, rules, hints)
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRESET, api, raw, setAcl, signIn } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

const only = process.argv.includes('--only');
const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase8.mjs'), '--skip-big', ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase9 failed while seeding Phase 8 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

/** The folder and template the Phase 9 probe and the manual steps use (shared with phase9-probe.mjs). */
export async function seedInvoiceSetup(admin) {
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const kids = async (id) => (await api(admin, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;
  const finance = (await kids(root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  if (!finance) throw new Error('Finance folder missing (run pnpm demo:phase1 first)');
  let inbox = (await kids(finance.id)).find((i) => i.kind === 'folder' && i.name === 'Invoice inbox');
  if (!inbox) inbox = await api(admin, 'POST', '/api/v1/folders', { parentId: finance.id, name: 'Invoice inbox' });
  const body = {
    key: 'invoice',
    name: 'Invoice',
    classificationRules: {
      threshold: 0.8,
      sources: [{ folderId: inbox.id, confidence: 0.9 }],
      keywords: [{ pattern: 'invoice', weight: 2 }, { pattern: 'total', weight: 1 }],
    },
    extractionHints: { minConfidence: 0.8, duplicateKey: ['vendor', 'invoice_no'] },
    fields: [
      { key: 'invoice_no', label: 'Invoice no', type: 'text', required: true, extractionHints: { anchor: { text: 'Invoice No', position: 'right' }, regex: { pattern: '(INV-\\d{4}-\\d+)' } } },
      { key: 'vendor', label: 'Vendor', type: 'text', required: true, extractionHints: { anchor: { text: 'Vendor' } } },
      { key: 'date', label: 'Date', type: 'date', extractionHints: { anchor: { text: 'Date' }, dateOrder: 'dmy' } },
      { key: 'amount', label: 'Amount', type: 'money', validation: { currency: 'EUR' }, extractionHints: { anchor: { text: 'Total' }, regex: { pattern: '([\\d ,.]+\\d)' } } },
    ],
  };
  const list = await api(admin, 'GET', '/api/v1/templates?status=all&limit=100');
  const existing = list.items.find((t) => t.key === 'invoice');
  if (!existing) {
    await api(admin, 'POST', '/api/v1/templates', body);
    return { inbox, finance };
  }
  // The Phase 5 seed already created "Invoice" (fields invoice_no, vendor, date, amount, paid): put the rules and the
  // hints on it, and make invoice no and vendor required as in a fresh template.
  const hints = Object.fromEntries(body.fields.map((f) => [f.key, f]));
  let r = await raw(admin, 'GET', `/api/v1/templates/${existing.id}`);
  r = await raw(admin, 'PATCH', `/api/v1/templates/${existing.id}`, { classificationRules: body.classificationRules, extractionHints: body.extractionHints }, { headers: { 'If-Match': r.headers.etag } });
  if (r.status !== 200) throw new Error(`PATCH template -> ${r.status} ${r.body.slice(0, 300)}`);
  for (const f of JSON.parse(r.body).fields.filter((x) => !x.retired && hints[x.key])) {
    const want = hints[f.key];
    r = await raw(admin, 'PATCH', `/api/v1/templates/${existing.id}/fields/${f.id}`, { extractionHints: want.extractionHints, ...(want.required ? { required: true } : {}) }, { headers: { 'If-Match': r.headers.etag } });
    if (r.status !== 200) throw new Error(`PATCH field ${f.key} -> ${r.status} ${r.body.slice(0, 300)}`);
  }
  return { inbox, finance };
}

try {
  step('Phase 9 seed: invoice template, rules, inbox folder');
  const admin = await signIn('acme', 'admin');
  const { inbox } = await seedInvoiceSetup(admin);
  console.log(`  folder Finance / Invoice inbox: ${inbox.id}`);
  console.log('  template Invoice (key invoice): rules and hints in place');

  // ivan has no role after Phase 2 and cannot read Finance: make him an indexer (review.process) and give him the
  // editor rights on the inbox, so he sees and works the items of that folder.
  step('ivan: Indexer role and editor on Finance / Invoice inbox');
  const ivan = await signIn('acme', 'ivan');
  const ivanId = (await api(ivan, 'GET', '/api/v1/me')).user.id;
  const indexer = (await api(admin, 'GET', '/api/v1/roles')).items.find((r) => r.key === 'indexer');
  if (!indexer) throw new Error('role indexer missing');
  await api(admin, 'PUT', `/api/v1/users/${ivanId}/roles`, { roleIds: [indexer.id] });
  const acl = await api(admin, 'GET', `/api/v1/folders/${inbox.id}/acl`);
  if (!acl.entries.some((e) => e.principal.type === 'user' && e.principal.id === ivanId)) {
    await setAcl(admin, 'folders', inbox.id, [
      ...acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
      { principalType: 'user', principalId: ivanId, rights: PRESET.editor },
    ]);
  }
  console.log('  ivan: role Indexer (review.process), editor on Invoice inbox');
  for (const f of ['invoice-1.png', 'invoice-2.png', 'invoice-3.png', 'invoice-4.png', 'invoice-5-degraded.png']) {
    const p = here(`./fixtures/invoices/${f}`);
    console.log(`  fixture ${f}: ${existsSync(p) ? 'ok' : 'MISSING (python tools/demo/fixtures/make_phase9_fixtures.py)'}`);
  }
  console.log(`
\x1b[1mPhase 9 demo, facts for the steps (docs/demo/phase-9.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      alice / demo (uploads), ivan / demo (reviewer), admin / demo (rules)
  Drag onto           Finance / Invoice inbox   tools/demo/fixtures/invoices/*.png   (5 files)
  Review queue        GET http://acme.localhost:${PORT}/api/v1/review-items   (review.process)
  Rules               GET /api/v1/admin/classification/rules    POST /api/v1/admin/classification/test
  Then                pnpm demo:verify 9   (automated version)
`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase9 failed: ${e.message}\x1b[0m`);
  process.exit(1);
}
