#!/usr/bin/env node
/**
 * `pnpm demo:break-sidecar` / `pnpm demo:fix-sidecar` (Phase 8 demo step 6).
 *
 * Breaks or repairs OCR only: the imaging container stays up (normalize keeps rendering pages), but `/ocr`
 * answers 503 OCR_UNAVAILABLE while the flag file /tmp/dms-imaging-ocr-disabled exists. The sidecar honours the
 * flag only when IMAGING_ALLOW_FAULT_FLAG=1 (set in infra/compose/pipe.yml for the dev stack; /tmp is its tmpfs, so a
 * container restart also clears the fault).
 *
 *   node tools/demo/sidecar-fault.mjs break|fix|status
 *
 * Env: DMS_IMAGING_CONTAINER=<name>  use `docker exec <name>` instead of `docker compose exec imaging`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FLAG = '/tmp/dms-imaging-ocr-disabled';
const compose = fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url));
const action = process.argv[2];
if (!['break', 'fix', 'status'].includes(action ?? '')) {
  console.error('usage: sidecar-fault.mjs break|fix|status');
  process.exit(2);
}

const shell = { break: `touch ${FLAG}`, fix: `rm -f ${FLAG}`, status: `test -e ${FLAG} && echo broken || echo ok` }[action];
const container = process.env.DMS_IMAGING_CONTAINER;
const args = container
  ? ['exec', container, 'sh', '-c', shell]
  : ['compose', '-f', compose, 'exec', '-T', 'imaging', 'sh', '-c', shell];
const res = spawnSync('docker', args, { encoding: 'utf8' });
if (res.status !== 0) {
  console.error(res.stderr.trim() || 'docker exec failed (is the imaging container running?)');
  process.exit(1);
}
const state = action === 'status' ? res.stdout.trim() : action === 'break' ? 'broken' : 'ok';
console.log(
  state === 'broken'
    ? 'OCR is now DOWN: uploads run scan, register, normalize, cleanup and then fail at ocr (about a minute of retries). `pnpm demo:fix-sidecar` repairs it.'
    : 'OCR is UP. In Admin > Pipeline, retry the failed job from ocr: it completes without running normalize again.',
);
