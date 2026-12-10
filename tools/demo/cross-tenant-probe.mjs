#!/usr/bin/env node
/**
 * `pnpm demo:cross-tenant-probe` (Phase 0 demo, step 6; also run by `pnpm demo:verify 1`): tenant isolation
 * checks against the running compose stack (`pnpm demo:phase0` or `pnpm demo:phase1`).
 *
 *  1. alice signs in on acme through the BFF; her session cookie is worthless on globex (401).
 *  2. alice gets an access token from the acme realm (Authorization Code + PKCE against Keycloak, as the
 *     dms-web client). With it, acme answers 200 and globex answers 401.
 *  3. In Postgres, as dms_api with no tenant set, `select count(*) from folder` returns 0 (RLS);
 *     with acme's tenant id set it sees acme's folders only. The Phase 1 tables return 0 rows without a tenant.
 *
 * Exits non-zero when any check fails.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { login, request } from '../dev/login-flow.mjs';

const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const KC = 'http://auth.localhost:8180';
const KC_ADMIN = 'http://localhost:8180';
const ACME = `http://acme.localhost:${PORT}`;
const GLOBEX = `http://globex.localhost:${PORT}`;
const COMPOSE = ['compose', '-f', fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url))];

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const form = (o) => new URLSearchParams(o).toString();
const decode = (s) => s.replace(/&amp;/g, '&');
const b64url = (buf) => buf.toString('base64url');

/** The dms-web client secret of realm t-<slug>, read through the Keycloak Admin API (dev admin). */
async function clientSecret(slug) {
  const t = await request(`${KC_ADMIN}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    cookies: false,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' }),
  });
  if (t.status !== 200) throw new Error(`Keycloak admin token: ${t.status} ${t.body}`);
  const auth = { Authorization: `Bearer ${JSON.parse(t.body).access_token}` };
  const c = await request(`${KC_ADMIN}/admin/realms/t-${slug}/clients?clientId=dms-web`, { cookies: false, headers: auth });
  const [client] = JSON.parse(c.body);
  if (!client) throw new Error(`client dms-web not found in realm t-${slug} (provisioned? run pnpm demo:phase0)`);
  const s = await request(`${KC_ADMIN}/admin/realms/t-${slug}/clients/${client.id}/client-secret`, { cookies: false, headers: auth });
  return JSON.parse(s.body).value;
}

/** Access token of <username> in realm t-<slug> (code flow + PKCE, like the BFF, without the BFF). */
async function accessToken(slug, origin, username, password) {
  const redirectUri = `${origin}/auth/callback`;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const realm = `${KC}/realms/t-${slug}/protocol/openid-connect`;
  let r = await request(
    `${realm}/auth?${form({ client_id: 'dms-web', response_type: 'code', scope: 'openid', redirect_uri: redirectUri, state: 'probe', code_challenge: challenge, code_challenge_method: 'S256' })}`,
  );
  for (let i = 0; i < 10 && r.location && !r.location.startsWith(redirectUri); i++) r = await request(r.location);
  if (!r.location?.startsWith(redirectUri)) {
    const action = r.body.match(/action="([^"]*)"/);
    if (!action) throw new Error(`t-${slug} login form not found (status ${r.status})`);
    r = await request(decode(action[1]), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ username, password }),
    });
    for (let i = 0; i < 10 && r.location && !r.location.startsWith(redirectUri); i++) r = await request(r.location);
  }
  if (!r.location?.startsWith(redirectUri)) throw new Error(`${username} could not sign in to t-${slug} (status ${r.status})`);
  const code = new URL(r.location).searchParams.get('code');
  const tok = await request(`${realm}/token`, {
    method: 'POST',
    cookies: false,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      client_id: 'dms-web',
      client_secret: await clientSecret(slug),
    }),
  });
  if (tok.status !== 200) throw new Error(`token exchange: ${tok.status} ${tok.body}`);
  return JSON.parse(tok.body).access_token;
}

/** Run statements in one psql session as <user>; returns the last output line. */
function psql(user, ...statements) {
  const out = execFileSync(
    'docker',
    [...COMPOSE, 'exec', '-T', 'postgres', 'psql', `postgresql://${user}:${user}@localhost:5432/dms`, '-v', 'ON_ERROR_STOP=1', '-tAq', ...statements.flatMap((x) => ['-c', x])],
    { encoding: 'utf8' },
  );
  return out.trim().split(/\r?\n/).pop() ?? '';
}

const short = (body) => body.replace(/\s+/g, ' ').slice(0, 120);

try {
  console.log('Phase 0 cross-tenant probe\n');

  // 1. BFF session cookie from acme (first: it needs a fresh Keycloak login form).
  const s = await login(`acme.localhost:${PORT}`, 'alice', 'demo');
  let r = await request(`${ACME}/api/v1/me`, { cookies: false, headers: { Cookie: s.cookie } });
  check('acme session on acme   GET /api/v1/me -> 200', r.status === 200, `${r.status} ${short(r.body)}`);
  r = await request(`${GLOBEX}/api/v1/me`, { cookies: false, headers: { Cookie: s.cookie } });
  check('acme session on globex GET /api/v1/me -> 401', r.status === 401, `${r.status} ${short(r.body)}`);


  // 2. Bearer token from the acme realm (reuses alice's Keycloak SSO session).
  const token = await accessToken('acme', ACME, 'alice', 'demo');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  console.log(`alice's acme access token: iss=${claims.iss} azp=${claims.azp}\n`);
  const bearer = { Authorization: `Bearer ${token}` };
  r = await request(`${ACME}/api/v1/folders/root`, { cookies: false, headers: bearer });
  check('acme token on acme   GET /api/v1/folders/root -> 200', r.status === 200, `${r.status} ${short(r.body)}`);
  r = await request(`${GLOBEX}/api/v1/folders/root`, { cookies: false, headers: bearer });
  check('acme token on globex GET /api/v1/folders/root -> 401', r.status === 401, `${r.status} ${short(r.body)}`);

  // 3. RLS in the database.
  const none = psql('dms_api', 'select count(*) from folder');
  check("psql as dms_api, no tenant: select count(*) from folder -> 0", none === '0', `count = ${none}`);
  const acmeId = psql('dms_platform', "select id from tenant where slug = 'acme'");
  const scoped = psql(
    'dms_api',
    `select set_config('app.tenant_id', '${acmeId}', false)`,
    `select count(*) filter (where tenant_id <> '${acmeId}') || ' ' || count(*) from folder`,
  );
  const [foreign, total] = (scoped ?? '').split(' ').map(Number);
  check("psql as dms_api, app.tenant_id = acme: folder sees acme's rows only (root included)", foreign === 0 && total >= 1, `other tenants = ${foreign}, acme = ${total}`);
  // Phase 1 tables (documents, content, ingest, audit) are tenant-owned with forced RLS too.
  for (const table of ['document', 'document_version', 'file_blob', 'upload', 'ingest_job', 'audit_event']) {
    const n = psql('dms_api', `select count(*) from ${table}`);
    check(`psql as dms_api, no tenant: select count(*) from ${table} -> 0`, n === '0', `count = ${n}`);
  }
} catch (e) {
  check('probe ran', false, e instanceof Error ? e.message : String(e));
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${failed ? `${failed} check(s) FAILED` : 'All isolation checks passed.'}`);
process.exit(failed ? 1 : 0);
