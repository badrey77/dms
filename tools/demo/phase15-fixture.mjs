#!/usr/bin/env node
/**
 * Prepares what `apps/web/e2e/demo/phase15.demo.ts` needs on a stack seeded with `pnpm demo:phase15` (run by the spec, re-runnable; disposals are permanent,
 * so every run uses its own data, like `phase15-probe.mjs`):
 *  - a run-stamped folder "Demo15 <run>" under Finance / Invoices 2026 with three invoices (two to destroy, one held);
 *  - a 1-day retention schedule assigned to that folder, the hold "Case 2026-17 <run>" on the third invoice;
 *  - the workspace clock moved to +2d (only this run's documents are due: the INV-7Y invoices need +7y).
 * `--reset` puts the clock back, releases the run-stamped holds and trashes the invoices they kept. Prints one JSON line: {run, folder, invoices: [a, b], held, hold, schedule}.
 * Needs the dev routes (DEV_CLOCK=1, as in the demo compose).
 */
import { api, raw, signIn } from './session.mjs';
import { activeInvoice, financeFolder, makeRecordsManager, recordsFolder } from './phase14.mjs';

const admin = await signIn('acme', 'admin');
if (process.argv.includes('--reset')) {
  const r = await raw(admin, 'POST', '/api/v1/dev/clock', { reset: true });
  // Leave nothing of the runs in the demo's due list: release the run-stamped holds and trash the invoices they kept
  // (otherwise, after `pnpm demo:clock +8y`, they show up next to INV-2603/INV-2604).
  let released = 0;
  try {
    const rita = await signIn('acme', 'rita');
    const alice = await signIn('acme', 'alice');
    const holds = await api(rita, 'GET', '/api/v1/legal-holds?limit=200');
    for (const h of holds.items.filter((x) => x.status === 'active' && /^Case 2026-17 \d{4}$/.test(x.name))) {
      const items = await api(rita, 'GET', `/api/v1/legal-holds/${h.id}/items?limit=50`);
      await raw(rita, 'POST', `/api/v1/legal-holds/${h.id}/release`, { reason: 'demo fixture cleanup' });
      released += 1;
      for (const it of items.items) {
        const doc = await raw(alice, 'GET', `/api/v1/documents/${it.documentId}`);
        if (doc.status === 200 && !['trashed', 'disposed'].includes(doc.json.status) && !doc.json.isRecord)
          await raw(alice, 'DELETE', `/api/v1/documents/${it.documentId}`, undefined, { headers: { 'If-Match': `W/"${doc.json.rowVersion}"` } });
      }
    }
  } catch (e) {
    console.error(`cleanup: ${e instanceof Error ? e.message : e}`);
  }
  console.log(JSON.stringify({ reset: r.status === 200, released }));
  process.exit(r.status === 200 ? 0 : 1);
}
const alice = await signIn('acme', 'alice');
let rita = await signIn('acme', 'rita');
await makeRecordsManager(admin, rita);
rita = await signIn('acme', 'rita');
// 6000-9999: the seeded invoices use INV-2603.., INV-4471 and INV-5000..INV-5288 (a same invoice number sends the ingest to review).
const RUN = String(6000 + Math.floor(Math.random() * 4000));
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
