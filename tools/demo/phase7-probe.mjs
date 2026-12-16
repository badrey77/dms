#!/usr/bin/env node
/**
 * Phase 7 probe (`pnpm demo:verify 7`, T7.90) against the seeded stack (`pnpm demo:phase7`): the API side of
 * docs/demo/phase-7.md, non-destructive (globex is suspended and un-suspended again, a support grant is created and
 * revoked, the quota override is restored; no tenant is created, so the probe can run any number of times).
 *
 *  1. platform API: operator token, tenant list (acme and globex with status/plan/storage), plans, audit
 *  2. tenant tokens refused on /platform/v1; the operator token is refused on tenant data without a grant
 *  3. tenant admin: GET /tenant, usage vs quota, identity provider list (globex-sso is not touched)
 *  4. quota: a tiny storage override on globex makes an upload fail QUOTA_EXCEEDED with the limit; restored afterwards
 *  5. metering: POST /usage/meter, the webhook sink lists signed tenant.usage_reported deliveries
 *  6. suspend / reactivate globex: 403 TENANT_SUSPENDED for gina, acme unaffected
 *  7. support access: request, approve by gina, operator reads (GET) and cannot write, revoke, access ends
 *  8. the platform audit log has every mutation above
 */
import { randomUUID } from 'node:crypto';
import { api, raw, signIn } from './session.mjs';
import { operatorToken, platformApi, platformRaw, PORT } from './platform-session.mjs';

const SINK = process.env.SINK_URL ?? 'http://localhost:8099';
let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok === 'warn') console.log(`  \x1b[33mWARN\x1b[0m ${name}${detail ? `: ${detail}` : ''}`);
  else console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let globexId = null;
let token = null;
let originalOverrides = null;
try {
  token = await operatorToken();
  const admin = await signIn('acme', 'admin');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');

  console.log('\n1. platform API');
  const me = await platformApi(token, 'GET', '/platform/v1/me');
  check('operator is signed in', !!me.subject, me.name ?? '');
  const list = await platformApi(token, 'GET', '/platform/v1/tenants?limit=100');
  const acme = list.items.find((t) => t.slug === 'acme');
  const globex = list.items.find((t) => t.slug === 'globex');
  check('tenant list has acme and globex, active, with plan and storage used', acme?.status === 'active' && globex?.status === 'active' && !!acme.plan && typeof acme.storageUsedBytes === 'number', list.items.map((t) => `${t.slug}:${t.status}`).join(' '));
  globexId = globex?.id;
  if (!globexId) throw new Error('run pnpm demo:phase7 first');
  const plans = await platformApi(token, 'GET', '/platform/v1/plans');
  check('plans: trial, standard, enterprise', ['trial', 'standard', 'enterprise'].every((p) => plans.items.some((x) => x.id === p)));
  const bad = await platformRaw(token, 'POST', '/platform/v1/tenants', { slug: 'Bad Slug', name: 'x', adminEmail: 'a@b.test' });
  check('invalid slug is refused (nothing is created)', bad.status === 400 || bad.status === 422, String(bad.status));

  console.log('\n2. platform and tenant tokens do not mix');
  const t1 = await raw(admin, 'GET', '/platform/v1/tenants');
  check('tenant host: /platform/v1 is 404', t1.status === 404, String(t1.status));
  const t2 = await raw(admin, 'GET', '/platform/v1/tenants', undefined, { host: `http://platform.localhost:${PORT}` });
  check('platform host: a tenant session is 401', t2.status === 401, String(t2.status));
  const t3 = await platformRaw(token, 'GET', '/api/v1/folders/root', undefined, `acme.localhost:${PORT}`);
  check('operator token on acme data without a grant', t3.status === 401 || t3.status === 403, String(t3.status));

  console.log('\n3. tenant admin API');
  const settings = await api(gina, 'GET', '/api/v1/tenant');
  check('GET /tenant', settings.slug === 'globex', settings.name);
  const usage = await api(gina, 'GET', '/api/v1/tenant/usage');
  check('GET /tenant/usage reports usage against the plan', !!usage.quota && !!usage.usage && Array.isArray(usage.meters), `plan ${usage.plan}`);
  const idps = await api(gina, 'GET', '/api/v1/tenant/idps');
  check('identity providers include globex-sso', idps.items.some((i) => i.alias === 'globex-sso'), idps.items.map((i) => i.alias).join(','));
  const bob = await signIn('acme', 'bob');
  const denied = await raw(bob, 'GET', '/api/v1/tenant/usage');
  check('a user without admin.tenant gets 403', denied.status === 403, String(denied.status));

  console.log('\n4. quota');
  const detail = await platformApi(token, 'GET', `/platform/v1/tenants/${globexId}`);
  originalOverrides = detail.overrides ?? {};
  const used = detail.usage?.usage?.storageBytes ?? 0;
  await platformApi(token, 'PATCH', `/platform/v1/tenants/${globexId}`, { quotaOverrides: { ...originalOverrides, storageBytes: used + 1024 } });
  const up = await raw(gina, 'POST', '/api/v1/uploads', { filename: 'big.pdf', size: 5 * 1024 * 1024, contentType: 'application/pdf' }, { headers: { 'Idempotency-Key': randomUUID() } });
  check('upload over the storage quota: 422 QUOTA_EXCEEDED with a limit', up.status === 422 && up.json?.code === 'QUOTA_EXCEEDED' && !!up.json?.limit, `${up.status} ${up.json?.code ?? ''} ${up.json?.limit?.metric ?? ''}`);
  await platformApi(token, 'PATCH', `/platform/v1/tenants/${globexId}`, { quotaOverrides: originalOverrides });
  originalOverrides = null;

  console.log('\n5. metering and the signed webhook');
  const sinkUp = await fetch(`${SINK}/deliveries`, { method: 'DELETE' }).then((r) => r.status === 204, () => false);
  const meter = await platformApi(token, 'POST', '/platform/v1/usage/meter', {});
  check('metering ran for every active tenant', meter.failed === 0 && meter.reported >= 2, JSON.stringify(meter));
  if (!sinkUp || !meter.webhook) check('webhook sink', 'warn', `sink ${sinkUp ? 'up' : 'down'}, webhook ${meter.webhook ? 'configured' : 'not configured'} (compose app profile sets both)`);
  else {
    await sleep(500);
    const got = (await (await fetch(`${SINK}/deliveries`)).json()).items;
    check('sink received tenant.usage_reported for acme and globex, valid signatures', ['acme', 'globex'].every((s) => got.some((d) => d.slug === s && d.type === 'tenant.usage_reported' && d.validSignature)), got.map((d) => `${d.slug}:${d.validSignature}`).join(' '));
  }
  const hist = await platformApi(token, 'GET', `/platform/v1/tenants/${globexId}/usage`);
  check('usage history has today', hist.items.length >= 1);

  console.log('\n6. suspend and reactivate');
  await platformApi(token, 'POST', `/platform/v1/tenants/${globexId}/suspend`, { reason: 'demo probe' });
  await sleep(300);
  const s1 = await raw(gina, 'GET', '/api/v1/me');
  check('globex: 403 TENANT_SUSPENDED (or the session was revoked: 401)', (s1.status === 403 && s1.json?.code === 'TENANT_SUSPENDED') || s1.status === 401, `${s1.status} ${s1.json?.code ?? ''}`);
  const a1 = await raw(admin, 'GET', '/api/v1/me');
  check('acme is unaffected', a1.status === 200, String(a1.status));
  await platformApi(token, 'POST', `/platform/v1/tenants/${globexId}/reactivate`, {});
  const gina2 = await signIn('globex', 'gina', 'demo', 'globex-sso');
  check('globex signs in again after reactivation', (await raw(gina2, 'GET', '/api/v1/me')).status === 200);

  console.log('\n7. support access');
  const grant = await platformApi(token, 'POST', `/platform/v1/tenants/${globexId}/support-grants`, { reason: 'ticket 42 (probe)' });
  check('grant requested', grant.status === 'requested');
  const before = await platformRaw(token, 'GET', '/api/v1/folders/root', undefined, `globex.localhost:${PORT}`);
  check('no access before approval', before.status === 401 || before.status === 403, String(before.status));
  await api(gina2, 'POST', `/api/v1/tenant/support-access/${grant.id}/approve`, { durationMinutes: 15 });
  const read = await platformRaw(token, 'GET', '/api/v1/folders/root', undefined, `globex.localhost:${PORT}`);
  check('approved: the operator reads globex (GET)', read.status === 200, String(read.status));
  const write = await platformRaw(token, 'POST', '/api/v1/folders', { parentId: read.json?.id ?? randomUUID(), name: 'support-probe' }, `globex.localhost:${PORT}`);
  check('approved: writes are refused (read-only)', write.status === 403, `${write.status} ${write.json?.code ?? ''}`);
  await api(gina2, 'POST', `/api/v1/tenant/support-access/${grant.id}/revoke`, {});
  const after = await platformRaw(token, 'GET', '/api/v1/folders/root', undefined, `globex.localhost:${PORT}`);
  check('revoked: access ends', after.status === 401 || after.status === 403, String(after.status));
  const tenantAudit = await api(gina2, 'GET', '/api/v1/audit?limit=50').catch(() => null);
  if (tenantAudit?.items) check('tenant audit shows the support access', tenantAudit.items.some((e) => String(e.action).startsWith('support_access.')));
  else check('tenant audit', 'warn', 'could not read /audit as gina');

  console.log('\n8. platform audit');
  const audit = await platformApi(token, 'GET', `/platform/v1/audit?limit=100`);
  const actions = new Set(audit.items.map((e) => e.action));
  check('platform audit has suspend, reactivate, update, meter and support grants', ['tenant.suspended', 'tenant.reactivated', 'tenant.updated', 'usage.metered'].every((a) => actions.has(a)) && [...actions].some((a) => a.startsWith('support_access')), [...actions].slice(0, 8).join(','));
} catch (e) {
  check('probe crashed', false, e instanceof Error ? e.message : String(e));
} finally {
  // Leave the stack as found.
  if (token && globexId) {
    if (originalOverrides) await platformRaw(token, 'PATCH', `/platform/v1/tenants/${globexId}`, { quotaOverrides: originalOverrides }).catch(() => undefined);
    await platformRaw(token, 'POST', `/platform/v1/tenants/${globexId}/reactivate`, {}).catch(() => undefined);
  }
}
console.log(failures ? `\nPhase 7 probe: ${failures} FAILED` : '\nPhase 7 probe: all checks passed');
process.exit(failures ? 1 : 0);
