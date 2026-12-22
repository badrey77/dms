#!/usr/bin/env node
/**
 * `pnpm demo:phase13` (T13.90): the Phase 12 stack and seed (`phase12.mjs` -> ... -> phase0), then the Phase 13 prerequisites
 * (docs/planning/phase13-interfaces.md):
 *
 *  - the group "AP leads" (member: bob), the escalation target;
 *  - the workflow `invoice-approval` gets an SLA on its manager step (due in 2 days, a reminder 12 hours before, escalation to
 *    AP leads 1 hour after it is overdue); published as a new version only when its content changed;
 *  - the workflow `manager-approval` (one step "Manager approval {invoiceNo}" for maria, the same SLA), started by hand on INV-5100;
 *  - the folder Finance / Manager review: admin owns it, maria reads it; it is NOT shared with alice or bob, so alice can open
 *    INV-5100 only through the temporary workflow grant of a delegation, and bob through the escalation;
 *  - the invoice INV-5100 (generated like the Phase 12 fixture) filed in that folder with a running `manager-approval`: the task
 *    "Manager approval INV-5100" is assigned to maria and due in 2 days. Running the script again restarts it (a new run, due in 2 days);
 *  - the dev clock is reset to the real time (the API and the worker run with DEV_CLOCK=1 in the demo compose).
 *
 *   pnpm demo:phase13               full reset
 *   pnpm demo:phase13 --no-reset    keep existing data
 *   pnpm demo:phase13 --only        only the Phase 13 setup on an already seeded stack
 *   pnpm demo:clock +3d             move the clock three days ahead (and evaluate SLAs now); `pnpm demo:clock reset` to go back
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PRESET, api, ingestFile, raw, setAcl, signIn, waitForIngest } from './session.mjs';
import { acmeInvoice } from './fixtures/make-phase12-fixtures.mjs';
import { READER, invoiceApprovalDefinition, seedWorkflowSetup } from './phase12.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

/** The SLA of the manager step: due in 2 days, a reminder 12 hours before, escalated to the AP leads 1 hour after it is overdue. */
const sla = (apLeadsId) => ({ dueIn: 'P2D', remindBefore: 'PT12H', escalation: { after: 'PT1H', action: 'escalate', to: { type: 'group', id: apLeadsId } } });

/** invoice-approval with the SLA on the manager step. */
export function invoiceApprovalWithSla({ apClerksId, mariaId, apLeadsId }) {
  const def = invoiceApprovalDefinition({ apClerksId, mariaId });
  def.steps.manager = { ...def.steps.manager, ...sla(apLeadsId), dueIn: 'P2D' };
  def.description = 'AP clerks review every invoice; invoices over 1000 also need the manager, who has 2 days before it escalates to the AP leads.';
  return def;
}

export function managerApprovalDefinition({ mariaId, apLeadsId }) {
  return {
    key: 'manager-approval',
    name: 'Manager approval',
    description: 'One step: the manager approves (2 days, then it escalates to the AP leads). Started by hand.',
    start: 'manager',
    steps: {
      manager: {
        type: 'task',
        name: 'Manager approval',
        title: 'Manager approval {invoiceNo}',
        assignee: { type: 'user', id: mariaId },
        ...sla(apLeadsId),
        outcomes: { approve: { label: 'Approve', next: 'approved' }, reject: { label: 'Reject', next: 'rejected', commentRequired: true } },
      },
      approved: { type: 'end', name: 'Approved', result: 'approved' },
      rejected: { type: 'end', name: 'Rejected', result: 'rejected' },
    },
  };
}

/** Publishes `definition` as a new version only when it differs from the enabled one. */
async function publishIfChanged(admin, definition) {
  const defs = (await api(admin, 'GET', `/api/v1/workflow-defs?key=${definition.key}&versions=all&limit=100`)).items;
  const enabled = defs.find((d) => d.enabled);
  const cur = enabled && (await api(admin, 'GET', `/api/v1/workflow-defs/${enabled.id}`));
  if (cur && JSON.stringify(cur.definition) === JSON.stringify(definition)) return cur;
  return api(admin, 'POST', '/api/v1/workflow-defs', { definition, enabled: true });
}

/** Sets the dev clock; null when the stack runs without DEV_CLOCK=1. */
export async function setClock(admin, body) {
  const r = await raw(admin, 'POST', '/api/v1/dev/clock', body);
  return r.status === 200 ? r.json : null;
}

/**
 * Group, SLA definitions, the restricted folder and a document with a running manager-approval. Idempotent. `no` is the invoice
 * number (INV-5100 for the demo, a fresh one for the probe). Returns what the probe needs.
 */
export async function seedSlaSetup(admin, alice, maria, bob, { no = 'INV-5100', total = '4 800,00' } = {}) {
  const base = await seedWorkflowSetup(admin, alice, maria);
  const bobId = bob.me.user.id;
  let apLeads = (await api(admin, 'GET', '/api/v1/groups?limit=200')).items.find((g) => g.name === 'AP leads');
  if (!apLeads) apLeads = await api(admin, 'POST', '/api/v1/groups', { name: 'AP leads', description: 'Accounts payable leads: receive escalated tasks' });
  await api(admin, 'PUT', `/api/v1/groups/${apLeads.id}/members`, { userIds: [bobId] });
  const invoiceDef = await publishIfChanged(admin, invoiceApprovalWithSla({ apClerksId: base.group.id, mariaId: base.mariaId, apLeadsId: apLeads.id }));
  const managerDef = await publishIfChanged(admin, managerApprovalDefinition({ mariaId: base.mariaId, apLeadsId: apLeads.id }));

  // Finance / Manager review: admin (owner) and maria (reader) only.
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const kids = async (id) => (await api(admin, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;
  const finance = (await kids(root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  if (!finance) throw new Error('Finance folder missing (run pnpm demo:phase9 first)');
  let review = (await kids(finance.id)).find((i) => i.kind === 'folder' && i.name === 'Manager review');
  if (!review) review = await api(admin, 'POST', '/api/v1/folders', { parentId: finance.id, name: 'Manager review' });
  await setAcl(admin, 'folders', review.id, [
    { principalType: 'user', principalId: admin.me.user.id, rights: PRESET.owner },
    { principalType: 'user', principalId: base.mariaId, rights: READER },
  ]);

  // The invoice: reuse it when it is already there, else upload it (it auto-starts invoice-approval, which we replace).
  let doc = (await kids(review.id)).find((i) => i.kind === 'document' && String(i.name).includes(no));
  if (!doc) {
    const bytes = Buffer.from(await acmeInvoice({ no, total }));
    const job = await waitForIngest(admin, (await ingestFile(admin, review.id, `invoice ${no}.pdf`, bytes, 'application/pdf')).id, 240_000);
    if (!job.documentId) throw new Error(`the invoice ${no} did not file`);
    doc = { id: job.documentId };
  }
  let runs = (await api(admin, 'GET', `/api/v1/documents/${doc.id}/workflows`)).items;
  // Wait a moment for the auto-start of a fresh upload to show.
  for (let i = 0; i < 10 && !runs.some((r) => r.status !== 'completed' && r.status !== 'cancelled') && runs.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    runs = (await api(admin, 'GET', `/api/v1/documents/${doc.id}/workflows`)).items;
  }
  for (const r of runs.filter((x) => x.status === 'running' || x.status === 'awaiting_external')) await api(admin, 'POST', `/api/v1/workflows/${r.id}/cancel`, { reason: 'demo seed: restart with the SLA' });
  const run = await api(admin, 'POST', `/api/v1/documents/${doc.id}/workflows`, { definitionKey: 'manager-approval' });
  const task = run.tasks.find((t) => t.status === 'open');
  return { ...base, bobId, apLeads, invoiceDef, managerDef, review, documentId: doc.id, run, task, no };
}

if (isMain) {
  const only = process.argv.includes('--only');
  const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase12.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
  if (seed.status !== 0) {
    console.error('\n\x1b[31mdemo:phase13 failed while seeding Phase 12 (see above).\x1b[0m');
    process.exit(seed.status ?? 1);
  }
  try {
    step('Phase 13 seed: AP leads, SLA on the manager step, INV-5100 with a running Manager approval');
    const admin = await signIn('acme', 'admin');
    const alice = await signIn('acme', 'alice');
    const maria = await signIn('acme', 'maria');
    const bob = await signIn('acme', 'bob');
    const s = await seedSlaSetup(admin, alice, maria, bob);
    console.log(`  group AP leads: ${s.apLeads.id} (bob)`);
    console.log(`  workflow invoice-approval: version ${s.invoiceDef.version} (manager step: due 2 days, escalate to AP leads)`);
    console.log(`  workflow manager-approval: version ${s.managerDef.version}`);
    console.log(`  folder Finance / Manager review: ${s.review.id} (admin owner, maria reader; alice and bob have no access)`);
    console.log(`  task "${s.task?.title}" for maria, due ${s.task?.dueAt}`);
    const aliceSees = (await raw(alice, 'GET', `/api/v1/documents/${s.documentId}`)).status;
    if (aliceSees !== 404) console.log(`  \x1b[33mwarning: alice can already read INV-5100 (status ${aliceSees}); check the ACL of Finance / Manager review\x1b[0m`);
    const clk = await setClock(admin, { reset: true });
    console.log(clk ? '  dev clock: reset to the real time' : '  \x1b[33mdev clock: POST /api/v1/dev/clock is missing: recreate the api and worker with DEV_CLOCK=1 (docker compose ... up -d api worker)\x1b[0m');
    console.log(`
\x1b[1mPhase 13 demo, facts for the steps (docs/demo/phase-13.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      maria / demo (manager), bob / demo (AP lead), alice / demo (clerk), admin / demo
  The task            "Manager approval INV-5100", due in 2 days (maria: Tasks, Mine)
  Move the clock      pnpm demo:clock +3d        (back: pnpm demo:clock reset)
  Email               Mailpit http://localhost:8025   ("Task escalated: Manager approval INV-5100")
  Then                pnpm demo:verify 13   (automated version: it uses its own invoice number and leaves INV-5100 as seeded)
`);
  } catch (e) {
    console.error(`\n\x1b[31mdemo:phase13 failed: ${e.message}\x1b[0m`);
    process.exit(1);
  }
}
