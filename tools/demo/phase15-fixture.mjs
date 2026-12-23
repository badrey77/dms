#!/usr/bin/env node
/**
 * Prepares what `apps/web/e2e/demo/phase15.demo.ts` needs on a stack seeded with `pnpm demo:phase15` (run by the spec, re-runnable; disposals are permanent,
 * so every run uses its own data, like `phase15-probe.mjs`):
 *  - a run-stamped folder "Demo15 <run>" under Finance / Invoices 2026 with three invoices (two to destroy, one held);
 *  - a 1-day retention schedule assigned to that folder, the hold "Case 2026-17 <run>" on the third invoice;
 *  - the workspace clock moved to +2d (only this run's documents are due: the INV-7Y invoices need +7y).
 * `--reset` puts the clock back. Prints one JSON line: {run, folder, invoices: [a, b], held, hold, schedule}.
 * Needs the dev routes (DEV_CLOCK=1, as in the demo compose).
 */
import { api, raw, signIn } from './session.mjs';
import { activeInvoice, financeFolder, makeRecordsManager, recordsFolder } from './phase14.mjs';

const admin = await signIn('acme', 'admin');
if (process.argv.includes('--reset')) {
  const r = await raw(admin, 'POST', '/api/v1/dev/clock', { reset: true });
  console.log(JSON.stringify({ reset: r.status === 200 }));
  process.exit(r.status === 200 ? 0 : 1);
}
const alice = await signIn('acme', 'alice');
let rita = await signIn('acme', 'rita');
await makeRecordsManager(admin, rita);
rita = await signIn('acme', 'rita');
const RUN = String(1000 + Math.floor(Math.random() * 8999));
const finance = await financeFolder(admin);
const parent = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
const folder = await recordsFolder(admin, parent, `Demo15 ${RUN}`, alice.me.user.id, rita.me.user.id);
const nos = [`INV-${RUN}A`, `INV-${RUN}B`, `INV-${RUN}C`];
const ids = [];
for (const no of nos) ids.push(await activeInvoice(admin, folder, no));
const schedule = await api(rita, 'POST', '/api/v1/retention-schedules', { code: `D15-${RUN}-1D`, name: `Demo15 ${RUN}, one day`, trigger: 'created', period: 'P1D', action: 'destroy', approvalRequired: true });
await api(rita, 'POST', `/api/v1/retention-schedules/${schedule.id}/assignments`, { targetType: 'folder', targetId: folder.id });
const hold = await api(rita, 'POST', '/api/v1/legal-holds', { name: `Case 2026-17 ${RUN}`, scope: { documents: [ids[2]] } });
const clock = await raw(admin, 'POST', '/api/v1/dev/clock', { offset: '+2d' });
if (clock.status !== 200) {
  console.error(`the dev clock did not move (${clock.status}): is the stack running with DEV_CLOCK=1?`);
  process.exit(1);
}
const names = [];
for (const id of ids) names.push((await api(admin, 'GET', `/api/v1/documents/${id}`)).name);
console.log(JSON.stringify({ run: RUN, folder: `Demo15 ${RUN}`, invoices: names.slice(0, 2), held: names[2], hold: hold.name, schedule: schedule.code }));
