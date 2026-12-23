#!/usr/bin/env node
/**
 * `pnpm demo:gc [--grace=0]` (T15.20): runs the blob garbage collector of the demo workspace now, through the dev-only route
 * `POST /api/v1/dev/gc` (the API runs with DEV_CLOCK=1 in the demo compose). `--grace=<hours>` is the grace period (default 0: every blob
 * that nothing references is deleted at once; the production default is BLOB_GC_GRACE_HOURS, 24).
 *
 * Reports: deleted (rows and storage objects), skipped-shared (still referenced by a live document, e.g. deduplicated with a disposed one),
 * skipped-held (of those, used by a document under legal hold) and skipped by a concurrent reference.
 */
import { raw, signIn } from './session.mjs';

const arg = process.argv.find((a) => a.startsWith('--grace='));
const grace = arg ? Number(arg.slice('--grace='.length)) : 0;
if (!Number.isFinite(grace) || grace < 0) {
  console.error('usage: pnpm demo:gc [--grace=<hours>]   e.g. pnpm demo:gc --grace=0');
  process.exit(2);
}
const admin = await signIn('acme', 'admin');
const r = await raw(admin, 'POST', '/api/v1/dev/gc', { graceHours: grace });
if (r.status === 404) {
  console.error('The dev GC route does not exist: the api and worker must run with DEV_CLOCK=1 (the demo compose sets it; recreate them: docker compose -f infra/docker-compose.yml --profile app up -d api worker).');
  process.exit(1);
}
if (r.status !== 200) {
  console.error(`POST /api/v1/dev/gc -> ${r.status} ${r.body.slice(0, 300)}`);
  process.exit(1);
}
const g = r.json;
console.log(`garbage collection (grace ${g.graceHours} h): ${g.status}`);
console.log(`  deleted                 ${g.deleted} blob(s), ${g.bytes} bytes (rows and storage objects)`);
console.log(`  skipped, shared         ${g.skippedShared} (still referenced by a live document)`);
console.log(`  skipped, held           ${g.skippedHeld} (of those, used by a document under legal hold)`);
console.log(`  skipped, new reference  ${g.skippedRace}`);
if (g.error) console.log(`  error: ${g.error}`);
process.exit(g.status === 'ok' ? 0 : 1);
