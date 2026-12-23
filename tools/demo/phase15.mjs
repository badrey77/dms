#!/usr/bin/env node
/**
 * `pnpm demo:phase15` (T15.90): the Phase 14 stack and seed (`phase14.mjs` -> ... -> phase0), then the Phase 15 prerequisites
 * (docs/planning/phase15-interfaces.md):
 *
 *  - the retention schedule INV-7Y (7 years from creation, destroy, approval required) created by rita and assigned to the Invoice template,
 *    so every invoice (the seeded ones included) is due 7 years after its creation date;
 *  - the legal hold "Case 2026-17" on two invoices of Finance / Invoices 2026 (INV-2603 and INV-2604), so step 1 of the demo shows both due
 *    documents and documents excluded by the hold.
 *
 * The clock is NOT moved: the demo does it (`pnpm demo:clock +8y`, step 1). Running the script again keeps whatever exists (an active hold of that
 * name is reused, a schedule with that code is reused).
 *
 *   pnpm demo:phase15               full reset
 *   pnpm demo:phase15 --no-reset    keep existing data
 *   pnpm demo:phase15 --only        only the Phase 15 setup on an already seeded stack
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { api, raw, signIn } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

/** The schedule `code` (created when missing: 7 years from creation, destroy, approval required) assigned to the Invoice template. Idempotent. */
export async function ensureInvoiceSchedule(rita, code = 'INV-7Y') {
  const list = await api(rita, 'GET', `/api/v1/retention-schedules?q=${encodeURIComponent(code)}&limit=50`);
  let schedule = list.items.find((s) => s.code.toLowerCase() === code.toLowerCase());
  if (!schedule) {
    schedule = await api(rita, 'POST', '/api/v1/retention-schedules', { code, name: 'Invoices, 7 years', trigger: 'created', period: 'P7Y', action: 'destroy', approvalRequired: true });
  }
  const tpl = (await api(rita, 'GET', '/api/v1/templates?limit=100')).items.find((t) => t.key === 'invoice');
  if (!tpl) throw new Error('the Invoice template is missing (run pnpm demo:phase9 first)');
  const assigned = await api(rita, 'GET', `/api/v1/retention-schedules/${schedule.id}/assignments`);
  if (!assigned.items.some((a) => a.targetType === 'template' && a.targetId === tpl.id)) {
    await api(rita, 'POST', `/api/v1/retention-schedules/${schedule.id}/assignments`, { targetType: 'template', targetId: tpl.id });
  }
  return { schedule, template: tpl };
}

/** The active hold `name`, or a new one on `documentIds`. */
export async function ensureHold(rita, name, documentIds) {
  const holds = await api(rita, 'GET', '/api/v1/legal-holds?status=active&limit=100');
  const found = holds.items.find((h) => h.name.toLowerCase() === name.toLowerCase());
  if (found) return { hold: found, created: false };
  return { hold: await api(rita, 'POST', '/api/v1/legal-holds', { name, description: 'Phase 15 demo: two invoices excluded from disposition', scope: { documents: documentIds } }), created: true };
}

if (isMain) {
  const only = process.argv.includes('--only');
  const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase14.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
  if (seed.status !== 0) {
    console.error('\n\x1b[31mdemo:phase15 failed while seeding Phase 14 (see above).\x1b[0m');
    process.exit(seed.status ?? 1);
  }
  try {
    step('Phase 15 seed: INV-7Y on the Invoice template, the hold "Case 2026-17" on two invoices');
    const admin = await signIn('acme', 'admin');
    const rita = await signIn('acme', 'rita');
    const { schedule } = await ensureInvoiceSchedule(rita);
    console.log(`  schedule ${schedule.code}: ${schedule.id} (7 years from creation, destroy, approval required), assigned to the Invoice template`);
    const root = await api(admin, 'GET', '/api/v1/folders/root');
    const finance = (await api(admin, 'GET', `/api/v1/folders/${root.id}/children?limit=200`)).items.find((i) => i.kind === 'folder' && i.name === 'Finance');
    const invoices = (await api(admin, 'GET', `/api/v1/folders/${finance.id}/children?limit=200`)).items.find((i) => i.kind === 'folder' && i.name === 'Invoices 2026');
    const held = [];
    for (const no of ['INV-2603', 'INV-2604']) {
      const kids = (await api(admin, 'GET', `/api/v1/folders/${invoices.id}/children?limit=200`)).items;
      const doc = kids.find((i) => i.kind === 'document' && new RegExp(`${no}(?![\\d-])`).test(String(i.name)));
      if (!doc) throw new Error(`the invoice ${no} is missing (run pnpm demo:phase14 first)`);
      held.push(doc);
    }
    const { hold, created } = await ensureHold(rita, 'Case 2026-17', held.map((d) => d.id));
    console.log(`  hold "${hold.name}": ${hold.id} (${created ? 'created' : 'already active'}) on ${held.map((d) => d.name).join(', ')}`);
    const rec = await raw(rita, 'GET', `/api/v1/documents/${held[0].id}/records`);
    console.log(`  due date of ${held[0].name}: ${rec.json?.retention?.dueAt ?? 'not computed yet (the worker recomputes within seconds)'}`);
    console.log(`
\x1b[1mPhase 15 demo, facts for the steps (docs/demo/phase-15.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      rita / demo (records manager), audrey / demo (auditor), alice / demo, admin / demo
  Schedule            INV-7Y on the Invoice template: every invoice is due 7 years after its creation date
  Hold                "Case 2026-17" on INV-2603 and INV-2604 (excluded from the due list)
  Clock               NOT moved: run  pnpm demo:clock +8y   (reset with  pnpm demo:clock reset)
  Then                Records -> Retention due; create a batch, approve it by typing the batch code; pnpm demo:gc --grace=0
  Automated version   pnpm demo:verify 15   (own folder, schedule and hold; moves the clock to +2d and resets it at the end)
`);
  } catch (e) {
    console.error(`\n\x1b[31mdemo:phase15 failed: ${e.message}\x1b[0m`);
    process.exit(1);
  }
}
