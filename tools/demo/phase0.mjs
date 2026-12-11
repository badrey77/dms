#!/usr/bin/env node
/**
 * `pnpm demo:phase0` (T0.90): bring up the whole stack in containers, reset the data, migrate, provision the
 * two demo tenants and print the Phase 0 demo checklist (docs/demo/phase-0.md).
 *
 *   pnpm demo:phase0               reset DB + buckets, build, start, provision
 *   pnpm demo:phase0 --no-reset    keep existing data (provisioning is idempotent)
 *   DMS_DEMO_SKIP_CHECKLIST=1      do not print the Phase 0 checklist (used by demo:phase1+)
 *
 * Env: DMS_EDGE_PORT (default 8080) moves the edge proxy when :8080 is taken.
 * Only needs Docker and Node; everything else runs in containers.
 */
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { request } from '../dev/login-flow.mjs';

const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const COMPOSE_FILE = fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url));
const COMPOSE = ['compose', '-f', COMPOSE_FILE, '--profile', 'app'];
const PROJECT = 'dms';
const reset = !process.argv.includes('--no-reset');

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
function docker(args, { capture = false } = {}) {
  const r = spawnSync('docker', args, { stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (r.status !== 0) {
    if (capture) process.stderr.write(r.stderr ?? '');
    throw new Error(`docker ${args.join(' ')} failed (exit ${r.status})`);
  }
  return r.stdout;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port: Number(port), host: '0.0.0.0' }, () => srv.close(() => resolve(true)));
  });
}

// [username, display name, Keycloak groups (sent in the `groups` claim, synced at login: T2.02)]
const ACME_USERS = [
  ['admin', 'Ada Admin', ''],
  ['alice', 'Alice Martin', 'finance,hr'],
  ['bob', 'Bob Brown', 'hr'],
  ['ivan', 'Ivan Indexer', ''],
  ['maria', 'Maria Manager', 'finance'],
  ['rita', 'Rita Records', ''],
  ['audrey', 'Audrey Auditor', ''],
];

function provision(args) {
  // Runs the provisioning CLI inside the api container (it reaches Keycloak and Postgres on the compose network).
  docker([...COMPOSE, 'exec', '-T', 'api', 'node', 'dist/cli/tenant-create.js', ...args]);
}

async function waitForTenant(slug) {
  // Unknown hosts are cached for a few seconds by the API: wait until the tenant resolves (401 = known, signed out).
  for (let i = 0; i < 30; i++) {
    const r = await request(`http://${slug}.localhost:${PORT}/api/v1/me`, { cookies: false }).catch(() => ({ status: 0 }));
    if (r.status === 401) return;
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`${slug}.localhost:${PORT} does not resolve to a tenant`);
}

try {
  docker(['version', '--format', '{{.Server.Version}}'], { capture: true });

  const edgeRunning = docker(['ps', '-q', '--filter', `name=^${PROJECT}-edge-1$`], { capture: true }).trim() !== '';
  if (!edgeRunning && !(await portFree(PORT))) {
    throw new Error(
      `port ${PORT} is already in use. Stop whatever listens on it, or pick another port:\n` +
        `  PowerShell: $env:DMS_EDGE_PORT = "8088"; pnpm demo:phase0\n  bash:       DMS_EDGE_PORT=8088 pnpm demo:phase0`,
    );
  }

  if (reset) {
    step('Reset: stop the stack and drop the database and object-storage volumes');
    docker([...COMPOSE, 'down', '--remove-orphans']);
    for (const v of ['pgdata', 'minio-data']) {
      spawnSync('docker', ['volume', 'rm', '-f', `${PROJECT}_${v}`], { stdio: 'ignore' });
    }
  }

  // Images are built one at a time by default: building them in parallel hung Docker Desktop
  // (WSL 2 backend) twice. DMS_PARALLEL_BUILD=1 restores the parallel build.
  if (process.env.DMS_PARALLEL_BUILD === '1') {
    step('Build the images (parallel, DMS_PARALLEL_BUILD=1)');
    docker([...COMPOSE, 'build']);
  } else {
    const config = JSON.parse(docker([...COMPOSE, 'config', '--format', 'json'], { capture: true }));
    // One service per image: `migrate` reuses the api image.
    const byImage = new Map();
    for (const [name, svc] of Object.entries(config.services ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (svc.build && !byImage.has(svc.image ?? name)) byImage.set(svc.image ?? name, name);
    }
    const services = [...byImage.values()];
    for (const [i, name] of services.entries()) {
      step(`Build image ${i + 1}/${services.length}: ${name} (one at a time; first run: several minutes)`);
      docker([...COMPOSE, 'build', name]);
    }
  }

  step('Start the stack (ClamAV takes up to ~3 min to become healthy)');
  // The one-shot `migrate` service applies the SQL migrations as dms_owner before api/worker start.
  docker([...COMPOSE, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '600']);

  step('Provision tenant acme (local accounts, password "demo")');
  provision([
    'acme',
    '--name',
    'Acme Corp',
    '--admin-email',
    'admin@acme.test',
    ...ACME_USERS.flatMap(([u, n, g]) => ['--user', g ? `${u}:${n}::${g}` : `${u}:${n}`]),
    '--password',
    'demo',
  ]);

  step('Provision tenant globex (brokered to the simulated corporate IdP ext-globex)');
  provision([
    'globex',
    '--name',
    'Globex Inc',
    '--admin-email',
    'gina@globex.example',
    '--idp',
    'oidc:http://auth.localhost:8180/realms/ext-globex',
    '--idp-client-id',
    't-globex-broker',
    '--idp-client-secret',
    'globex-broker-secret',
    '--idp-alias',
    'globex-sso',
    '--idp-name',
    'Globex SSO',
  ]);

  await waitForTenant('acme');
  await waitForTenant('globex');
  const ready = await request(`http://acme.localhost:${PORT}/health/ready`, { cookies: false });

  const u = (s) => `http://${s}.localhost:${PORT}`;
  // demo:phase1 (and later phases) reuse this script for the stack and print their own checklist.
  if (process.env.DMS_DEMO_SKIP_CHECKLIST === '1') process.exit(0);
  console.log(`
\x1b[1;32mPhase 0 stack is up.\x1b[0m  /health/ready: ${ready.status} ${ready.body}

Demo checklist (docs/demo/phase-0.md). Use Chrome, Edge or Firefox (Safari: see the doc for hosts entries).
  1. docker compose -f infra/docker-compose.yml ps          -> every service healthy (migrate, minio-bootstrap exited 0)
  2. ${u('acme')}/health/ready                         -> {"status":"ok",...}
  3. ${u('acme')}  -> Acme Keycloak login (realm t-acme); alice / demo
       -> shell shows "Acme Corp" and "Alice Martin"; Browse shows root "Acme Corp", "This folder is empty"
  4. ${u('globex')} (same browser) -> NOT signed in; click "Globex SSO"; gina / demo
       -> shell shows "Globex Inc" and the empty root "Globex Inc"
  5. On the Globex login page, alice / demo -> "Invalid username or password."
  6. pnpm demo:cross-tenant-probe -> acme token on globex = 401; psql as dms_api without tenant: count(*) from folder = 0
  7. Private window: ${u('acme')}/api/v1/me -> 401 application/problem+json
     ${u('nope')} -> "Workspace not found"
  8. ${u('platform')} -> platform console shell

Users (password demo): acme: admin, alice, bob, ivan, maria, rita, audrey; globex (via Globex SSO): gina, gary
Consoles: Keycloak http://auth.localhost:8180 (admin/admin), Mailpit http://localhost:8025, MinIO http://localhost:9001
Automated check: pnpm demo:verify 0      Stop: pnpm demo:down`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase0 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 <service>');
  process.exit(1);
}

