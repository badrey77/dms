#!/usr/bin/env node
/**
 * `pnpm demo:phase12` (T12.90): the Phase 11 stack and seed (`phase11.mjs` -> ... -> phase0), then the Phase 12 prerequisites
 * (docs/planning/phase12-interfaces.md):
 *
 *  - the group "AP clerks" (member: alice) and read access for maria (the manager) on Finance / Invoice inbox, where the invoices land;
 *  - the workflow definition `invoice-approval` (auto-start when a document of the template Invoice is filed):
 *      step 1 "Review invoice {invoiceNo}" -> AP clerks; approve leads to step 2 when amount > 1000, else the workflow ends approved;
 *      step 2 "Manager approval {invoiceNo}" -> maria; reject needs a comment (also in step 1);
 *    published as a new version only when its content changed, so the script can run again;
 *  - the Invoice hint for the invoice number accepts `INV-4800` as well as `INV-2026-0101`;
 *  - the committed fixture tools/demo/fixtures/invoices/acme-4800.pdf (amount 4 800, invoice no INV-4800, a text layer: extracted
 *    at confidence 1, so it files without review).
 *
 *   pnpm demo:phase12               full reset
 *   pnpm demo:phase12 --no-reset    keep existing data
 *   pnpm demo:phase12 --only        only the Phase 12 setup on an already seeded stack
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
export const READER = ['readMeta', 'readContent', 'download'];

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

/** The invoice-approval definition (shared with phase12-probe.mjs). */
export function invoiceApprovalDefinition({ apClerksId, mariaId }) {
  return {
    key: 'invoice-approval',
    name: 'Invoice approval',
    description: 'AP clerks review every invoice; invoices over 1000 also need the manager.',
    trigger: { templateKey: 'invoice' },
    start: 'review',
    steps: {
      review: {
        type: 'task',
        name: 'Review',
        title: 'Review invoice {invoiceNo}',
        assignee: { type: 'group', id: apClerksId },
        dueIn: 'P2D',
        outcomes: {
          approve: { label: 'Approve', next: [{ when: { '>': [{ var: 'amount' }, 1000] }, next: 'manager' }, { next: 'approved' }] },
          reject: { label: 'Reject', next: 'rejected', commentRequired: true },
        },
      },
      manager: {
        type: 'task',
        name: 'Manager approval',
        title: 'Manager approval {invoiceNo}',
        assignee: { type: 'user', id: mariaId },
        dueIn: 'P3D',
        outcomes: {
          approve: { label: 'Approve', next: 'approved' },
          reject: { label: 'Reject', next: 'rejected', commentRequired: true },
        },
      },
      approved: { type: 'end', name: 'Approved', result: 'approved' },
      rejected: { type: 'end', name: 'Rejected', result: 'rejected' },
    },
  };
}

/** Group, access, Invoice hint and the workflow definition. Idempotent. Returns ids for the probe. */
export async function seedWorkflowSetup(admin, alice, maria) {
  const aliceId = alice.me.user.id;
  const mariaId = maria.me.user.id;
  // The group AP clerks (alice).
  let group = (await api(admin, 'GET', '/api/v1/groups?limit=200')).items.find((g) => g.name === 'AP clerks');
  if (!group) group = await api(admin, 'POST', '/api/v1/groups', { name: 'AP clerks', description: 'Accounts payable: review incoming invoices' });
  await api(admin, 'PUT', `/api/v1/groups/${group.id}/members`, { userIds: [aliceId] });
  // The inbox: the AP clerks work there, maria reads (she needs the document for her approval).
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const kids = async (id) => (await api(admin, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;
  const finance = (await kids(root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  const inbox = finance && (await kids(finance.id)).find((i) => i.kind === 'folder' && i.name === 'Invoice inbox');
  if (!inbox) throw new Error('Finance / Invoice inbox missing (run pnpm demo:phase9 first)');
  const acl = await api(admin, 'GET', `/api/v1/folders/${inbox.id}/acl`);
  const entries = acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
  const want = [
    { principalType: 'group', principalId: group.id, rights: PRESET.editor },
    { principalType: 'user', principalId: mariaId, rights: READER },
  ];
  let changed = false;
  for (const w of want) {
    if (!entries.some((e) => e.principalType === w.principalType && e.principalId === w.principalId)) {
      entries.push(w);
      changed = true;
    }
  }
  if (changed) await setAcl(admin, 'folders', inbox.id, entries);
  // The Invoice template: accept INV-4800 as well as INV-2026-0101 for the invoice number (widening only).
  const tpl = (await api(admin, 'GET', '/api/v1/templates?status=all&limit=100')).items.find((t) => t.key === 'invoice');
  if (!tpl) throw new Error('template Invoice missing (run pnpm demo:phase9 first)');
  const full = await raw(admin, 'GET', `/api/v1/templates/${tpl.id}`);
  const field = JSON.parse(full.body).fields.find((f) => f.key === 'invoice_no' && !f.retired);
  const pattern = '(INV-\\d{4}(?:-\\d+)?)';
  if (field && field.extractionHints?.regex?.pattern !== pattern) {
    const r = await raw(admin, 'PATCH', `/api/v1/templates/${tpl.id}/fields/${field.id}`, { extractionHints: { ...(field.extractionHints ?? {}), regex: { pattern } } }, { headers: { 'If-Match': full.headers.etag } });
    if (r.status !== 200) throw new Error(`PATCH template field invoice_no -> ${r.status} ${r.body.slice(0, 300)}`);
  }
  // The definition: a new version only when the content differs from the enabled one.
  const definition = invoiceApprovalDefinition({ apClerksId: group.id, mariaId });
  const defs = (await api(admin, 'GET', '/api/v1/workflow-defs?key=invoice-approval&versions=all&limit=100')).items;
  const enabled = defs.find((d) => d.enabled);
  let def = enabled && (await api(admin, 'GET', `/api/v1/workflow-defs/${enabled.id}`));
  if (!def || JSON.stringify(def.definition) !== JSON.stringify(definition)) def = await api(admin, 'POST', '/api/v1/workflow-defs', { definition, enabled: true });
  return { group, inbox, def, aliceId, mariaId };
}

if (isMain) {
  const only = process.argv.includes('--only');
  const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase11.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
  if (seed.status !== 0) {
    console.error('\n\x1b[31mdemo:phase12 failed while seeding Phase 11 (see above).\x1b[0m');
    process.exit(seed.status ?? 1);
  }
  try {
    step('Phase 12 seed: AP clerks group, maria on the inbox, Invoice hint, workflow invoice-approval');
    const admin = await signIn('acme', 'admin');
    const alice = await signIn('acme', 'alice');
    const maria = await signIn('acme', 'maria');
    const { group, inbox, def } = await seedWorkflowSetup(admin, alice, maria);
    console.log(`  group AP clerks: ${group.id} (alice)`);
    console.log(`  folder Finance / Invoice inbox: ${inbox.id} (AP clerks editor, maria reader)`);
    console.log(`  workflow invoice-approval: version ${def.version}, enabled (auto-start: template Invoice filed)`);
    const fixture = here('./fixtures/invoices/acme-4800.pdf');
    console.log(`  fixture invoices/acme-4800.pdf: ${existsSync(fixture) ? 'ok' : 'MISSING (node tools/demo/fixtures/make-phase12-fixtures.mjs)'}`);
    console.log(`
\x1b[1mPhase 12 demo, facts for the steps (docs/demo/phase-12.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      alice / demo (AP clerk), maria / demo (manager), admin / demo (definitions)
  Upload              Finance / Invoice inbox   tools/demo/fixtures/invoices/acme-4800.pdf   (amount 4 800, INV-4800)
  Tasks               GET http://acme.localhost:${PORT}/api/v1/tasks?view=queue   (alice: AP clerks queue)   ?view=mine (maria)
  Definitions         GET /api/v1/workflow-defs   (admin: all versions with the steps)
  Then                pnpm demo:verify 12   (automated version: it uploads its own invoices with fresh invoice numbers)
`);
  } catch (e) {
    console.error(`\n\x1b[31mdemo:phase12 failed: ${e.message}\x1b[0m`);
    process.exit(1);
  }
}
