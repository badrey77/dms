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
if (!existsSync(spec)) {
  console.error(`no demo script for phase ${phase} (${spec})`);
  process.exit(2);
}

// pnpm is a .cmd shim on Windows, so it needs a shell; node (whose path may contain spaces) does not.
const run = (cmd, args, env = {}, shell = false) =>
  spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell, env: { ...process.env, ...env } }).status ?? 1;

let failed = 0;
const probes = { 0: 'tools/demo/cross-tenant-probe.mjs', 1: 'tools/demo/cross-tenant-probe.mjs' };
if (probes[phase]) {
  console.log(`\n== Phase ${phase}: API and database probes`);
  failed += run(process.execPath, [probes[phase]]) === 0 ? 0 : 1;
}
console.log(`\n== Phase ${phase}: browser demo (Playwright, headless Chromium)`);
failed += run('pnpm', ['--filter', '@dms/web', 'exec', 'playwright', 'test', '-c', 'playwright.demo.config.ts'], { DMS_DEMO_PHASE: phase }, process.platform === 'win32') === 0 ? 0 : 1;

console.log(failed ? `\nPhase ${phase} demo: FAILED` : `\nPhase ${phase} demo: all steps verified`);
process.exit(failed ? 1 : 0);
