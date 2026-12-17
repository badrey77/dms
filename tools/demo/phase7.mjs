#!/usr/bin/env node
/**
 * `pnpm demo:phase7` (T7.90): the Phase 6 stack and seed (`phase6.mjs` → … → phase0: tenants acme and globex, users,
 * documents), then the Phase 7 prerequisites (docs/planning/phase7-interfaces.md §9):
 *
 *  - realm `platform` (operators) exists, with operator `operator` / `demo`, the console client and the dev client
 *    `dms-platform-cli` (direct grants; used by this repo's scripts and probes);
 *  - realm `ext-initech` simulates Initech's corporate IdP: user `ines` / `demo` (groups `engineering`, `staff`) and the
 *    client `t-initech-broker` the demo plugs into the workspace. Its issuer and client are printed below;
 *  - `tools/demo/fixtures/big-25mb.pdf` (25 MB, generated here, not committed) for the quota step;
 *  - the webhook sink on http://localhost:8099 (compose service `webhook-sink`, started with the app profile).
 *
 *   pnpm demo:phase7               full reset
 *   pnpm demo:phase7 --no-reset    keep existing data
 *
 * Env: DMS_EDGE_PORT (default 8080), KEYCLOAK_URL (default http://localhost:8180).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const KC = process.env.KEYCLOAK_URL ?? 'http://localhost:8180';
const KC_PUBLIC = 'http://auth.localhost:8180';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const BIG_PDF = here('./fixtures/big-25mb.pdf');
const BIG_PDF_BYTES = 25 * 1024 * 1024;

const seed = spawnSync(process.execPath, [here('./phase6.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase7 failed while seeding Phase 6 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

// ---- Keycloak admin REST (master realm, admin-cli) ----

async function adminToken() {
  const r = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' }),
  });
  if (!r.ok) throw new Error(`Keycloak admin login failed: ${r.status}`);
  return (await r.json()).access_token;
}

async function kc(token, method, path, body, ok = [200, 201, 204]) {
  const r = await fetch(`${KC}/admin/realms${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!ok.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${(await r.text()).slice(0, 300)}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

const realmExists = async (token, realm) => (await fetch(`${KC}/admin/realms/${realm}`, { headers: { authorization: `Bearer ${token}` } })).status === 200;

async function ensurePlatformRealm(token) {
  if (!(await realmExists(token, 'platform'))) {
    const rep = JSON.parse(readFileSync(here('../../infra/keycloak/realms/platform.json'), 'utf8'));
    await kc(token, 'POST', '', rep);
    console.log('  created realm platform (operator / demo)');
  }
  // The console client accepts the edge port in use; the CLI client is for scripts (direct grant, no secret).
  const clients = await kc(token, 'GET', '/platform/clients?clientId=dms-console');
  const origin = `http://platform.localhost:${PORT}`;
  // The console is a browser SPA: a public client with PKCE (a realm imported by an older build had it confidential).
  if (clients[0] && (!(clients[0].redirectUris ?? []).includes(`${origin}/*`) || clients[0].publicClient !== true)) {
    await kc(token, 'PUT', `/platform/clients/${clients[0].id}`, {
      ...clients[0],
      publicClient: true,
      redirectUris: [...new Set([...(clients[0].redirectUris ?? []), `${origin}/*`])],
      attributes: { ...(clients[0].attributes ?? {}), 'pkce.code.challenge.method': 'S256' },
    });
  }
  const cli = await kc(token, 'GET', '/platform/clients?clientId=dms-platform-cli');
  if (!cli.length) {
    await kc(token, 'POST', '/platform/clients', {
      clientId: 'dms-platform-cli',
      name: 'DMS platform scripts (dev)',
      enabled: true,
      protocol: 'openid-connect',
      publicClient: true,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: true,
      fullScopeAllowed: true,
    });
    console.log('  created client dms-platform-cli');
  }
  // `operator` has the role and the password demo even on a realm created by an older import.
  const users = await kc(token, 'GET', '/platform/users?exact=true&username=operator');
  if (!users.length) throw new Error('realm platform has no user "operator"');
}

async function ensureInitechIdp(token) {
  if (await realmExists(token, 'ext-initech')) return;
  // Same shape as ext-globex (infra/keycloak/realms/ext-globex.json): a client the tenant realm brokers through,
  // a `groups` claim, and the demo users.
  const rep = JSON.parse(readFileSync(here('../../infra/keycloak/realms/ext-globex.json'), 'utf8').replaceAll('globex', 'initech').replaceAll('Globex', 'Initech'));
  rep.groups = [{ name: 'engineering' }, { name: 'staff' }];
  rep.users = [
    { username: 'ines', enabled: true, email: 'ines@initech.example', emailVerified: true, firstName: 'Ines', lastName: 'Iversen', credentials: [{ type: 'password', value: 'demo', temporary: false }], groups: ['/engineering', '/staff'] },
    { username: 'ivo', enabled: true, email: 'ivo@initech.example', emailVerified: true, firstName: 'Ivo', lastName: 'Iversen', credentials: [{ type: 'password', value: 'demo', temporary: false }], groups: ['/staff'] },
  ];
  await kc(token, 'POST', '', rep);
  console.log('  created realm ext-initech (ines / demo)');
}

function ensureBigPdf() {
  if (existsSync(BIG_PDF) && statSync(BIG_PDF).size >= BIG_PDF_BYTES) return;
  // A valid one-page PDF whose content stream is padded with a comment to 25 MiB (not committed).
  const header = '%PDF-1.4\n';
  const pad = Buffer.alloc(BIG_PDF_BYTES - 700, 0x20);
  const body = Buffer.concat([
    Buffer.from(`${header}1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length ${pad.length + 60} >>\nstream\nBT /F1 18 Tf 72 760 Td (Initech big file: 25 MB quota test) Tj ET\n%`),
    pad,
    Buffer.from('\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n'),
  ]);
  writeFileSync(BIG_PDF, body);
  console.log(`  wrote ${BIG_PDF} (${(body.length / 1024 / 1024).toFixed(1)} MB)`);
}

try {
  step('Phase 7 seed: platform realm, simulated Initech IdP, 25 MB fixture');
  const token = await adminToken();
  await ensurePlatformRealm(token);
  await ensureInitechIdp(token);
  ensureBigPdf();

  const sink = await fetch('http://localhost:8099/healthz').then((r) => r.ok, () => false);
  console.log(`  webhook sink on :8099 ${sink ? 'is up' : 'is NOT answering (docker compose --profile app up -d webhook-sink)'}`);

  console.log(`
\x1b[1mPhase 7 demo, facts for the steps (docs/demo/phase-7.md)\x1b[0m
  Platform console    http://platform.localhost:${PORT}        operator / demo
  Mailpit             http://localhost:8025
  Webhook sink        http://localhost:8099                    (signed tenant.usage_reported deliveries)
  Initech corporate IdP (simulated Keycloak realm \x1b[1mext-initech\x1b[0m), for Admin -> Identity providers -> Add OIDC provider:
      Issuer          ${KC_PUBLIC}/realms/ext-initech
      Client ID       t-initech-broker
      Client secret   initech-broker-secret
      Users           ines / demo (groups engineering, staff),  ivo / demo
  Quota file          tools/demo/fixtures/big-25mb.pdf  (25 MB)
  Then                pnpm demo:meter-usage   (step 7)      pnpm demo:verify 7   (automated version)
`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase7 failed: ${e.message}\x1b[0m`);
  process.exit(1);
}
