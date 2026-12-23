#!/usr/bin/env node
/**
 * `pnpm demo:verify <phase>`: the automated version of docs/demo/phase-<phase>.md against the running stack
 * (start it with `pnpm demo:phase<phase>`). Runs the phase's API/DB probes, then its Playwright script
 * (apps/web/e2e/demo/phase<phase>.demo.ts) in headless Chromium.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const phase = process.argv[2];
if (!phase || !/^\d+$/.test(phase)) {
  console.error('usage: pnpm demo:verify <phase>   e.g. pnpm demo:verify 0');
  process.exit(2);
}
const root = fileURLToPath(new URL('../..', import.meta.url));
const spec = fileURLToPath(new URL(`../../apps/web/e2e/demo/phase${phase}.demo.ts`, import.meta.url));

// pnpm is a .cmd shim on Windows, so it needs a shell; node (whose path may contain spaces) does not.
const run = (cmd, args, env = {}, shell = false) =>
  spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell, env: { ...process.env, ...env } }).status ?? 1;

let failed = 0;
const probes = {
  0: ['tools/demo/cross-tenant-probe.mjs'],
  1: ['tools/demo/cross-tenant-probe.mjs'],
  // Phase 2: the isolation suite (T2.09) and the audit chain (T2.07).
  2: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/audit-verify.mjs'],
  // Phase 3: isolation again (new /me endpoints and the restore route), then restore / recents / preferences.
  3: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase3-probe.mjs'],
  // Phase 4: isolation (templates, tags, metadata, links), then templates / metadata / tags / links / history.
  4: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase4-probe.mjs'],
  // Phase 5: isolation (search, saved searches, invitations, admin folders + search leak module), then search
  // ACL leaks, query language, saved searches, live-index latency, invitations, admin folders.
  5: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase5-probe.mjs'],
  // Phase 6: isolation (annotations, stamps, operations, version metadata + the annotations module), then annotations,
  // redaction marks, version rules, stamp catalogue and bulk operations. The browser script is the UI stream's phase6.demo.ts.
  6: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase6-probe.mjs'],
  // Phase 7: isolation (platform vs tenant tokens, tenant admin routes), then the platform API, quotas, metering + webhook,
  // suspend/reactivate and support access (tools/demo/phase7-probe.mjs). The browser script is the UI stream's phase7.demo.ts.
  7: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase7-probe.mjs'],
  // Phase 8: isolation again, then realtime stream, OCR (English and Arabic scans), conversion, language settings,
  // break/fix sidecar and retry from ocr (tools/demo/phase8-probe.mjs). The browser script is the UI stream's phase8.demo.ts.
  8: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase8-probe.mjs'],
  // Phase 9: isolation (review routes and classification admin), then rules, five invoices (4 filed, 1 in review), the queue,
  // lease, submit-resume and search (tools/demo/phase9-probe.mjs). The browser script is the UI stream's phase9.demo.ts.
  9: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase9-probe.mjs'],
  // Phase 10: isolation (batches, capture sources, maintenance, platform volume stats), then bulk import, watched folder with
  // separator sheets, mailbox, source status and platform stats (tools/demo/phase10-probe.mjs). Browser script: the UI stream's phase10.demo.ts.
  10: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase10-probe.mjs'],
  // Phase 11: isolation (redaction routes), then find-text, marks, apply, the leak checks as a Reader without viewUnredacted, search,
  // revision 2 (tools/demo/phase11-probe.mjs). Browser script: the UI stream's phase11.demo.ts.
  11: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase11-probe.mjs'],
  // Phase 12: isolation (workflow-defs, tasks, workflow runs), then the invoice-approval flow: auto-start on filing, group queue, claim, approve,
  // manager reject with a required comment, restart as a new instance, Active (tools/demo/phase12-probe.mjs). Browser script: the UI stream's phase12.demo.ts.
  12: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase12-probe.mjs'],
  // Phase 13: isolation (notifications, delegate, bulk, external reply), then SLA escalation after +3d, the Mailpit email, notifications and read-all,
  // delegation with the workflow grant (tools/demo/phase13-probe.mjs). Browser script: the UI stream's phase13.demo.ts.
  13: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase13-probe.mjs'],
  // Phase 14: isolation (retention schedules, legal holds, records), then the 4 demo steps by API: INV-7Y on a folder with the impact preview and the due date,
  // declare record and every frozen path (409 RECORD_FROZEN), a legal hold on a folder and every refused delete (409 LEGAL_HOLD_ACTIVE), release
  // (tools/demo/phase14-probe.mjs). Browser script: the UI stream's phase14.demo.ts.
  14: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase14-probe.mjs'],
  // Phase 15: isolation (dispositions, due list, audit export), then the due list with a held document, a batch with typed approval executed by the worker,
  // the stub and certificate, the dev GC, release and sweep again, and the audit explorer (filter, CSV export, verify) as audrey (tools/demo/phase15-probe.mjs).
  // Browser script: the UI stream's phase15.demo.ts.
  15: ['tools/demo/cross-tenant-probe.mjs', 'tools/isolation/run.mjs', 'tools/demo/phase15-probe.mjs'],
};
for (const probe of probes[phase] ?? []) {
  console.log(`\n== Phase ${phase}: ${probe}`);
  failed += run(process.execPath, [probe]) === 0 ? 0 : 1;
}
if (!probes[phase] && !existsSync(spec)) {
  console.error(`no demo script for phase ${phase} (${spec})`);
  process.exit(2);
}
if (!existsSync(spec)) console.log(`\n== Phase ${phase}: no browser demo script yet (${spec}); probes only`);
else {
  console.log(`\n== Phase ${phase}: browser demo (Playwright, headless Chromium)`);
  failed += run('pnpm', ['--filter', '@dms/web', 'exec', 'playwright', 'test', '-c', 'playwright.demo.config.ts'], { DMS_DEMO_PHASE: phase }, process.platform === 'win32') === 0 ? 0 : 1;
}

console.log(failed ? `\nPhase ${phase} demo: FAILED` : `\nPhase ${phase} demo: all steps verified`);
process.exit(failed ? 1 : 0);
