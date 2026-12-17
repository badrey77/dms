/**
 * Platform vs tenant (T7.01-T7.07): tenant sessions cannot reach /platform/v1 (on any host), platform operator tokens
 * cannot reach tenant data without an approved support grant, and the tenant admin routes of globex only ever show
 * globex's own data (idps, usage, support grants, logo).
 */
import { randomUUID } from 'node:crypto';
import { operatorToken, platformRaw } from '../../demo/platform-session.mjs';

export default {
  name: 'platform',
  async run(ctx) {
    const { acme, globex } = ctx;
    const PORT = process.env.DMS_EDGE_PORT ?? '8080';
    const platformHost = `http://platform.localhost:${PORT}`;

    // 1. tenant sessions on /platform/v1
    for (const [who, s] of [['acme admin', acme.session], ['globex admin', globex.session]]) {
      const onTenant = await ctx.raw(s, 'GET', '/platform/v1/tenants');
      ctx.check(`${who}: /platform/v1/tenants on its tenant host`, onTenant.status === 404, String(onTenant.status));
      const onPlatform = await ctx.raw(s, 'GET', '/platform/v1/tenants', undefined, { host: platformHost });
      ctx.check(`${who}: session cookie on the platform host`, onPlatform.status === 401, String(onPlatform.status));
      const vol = await ctx.raw(s, 'GET', '/platform/v1/volumes', undefined, { host: platformHost });
      ctx.check(`${who}: session cookie on /platform/v1/volumes`, vol.status === 401, String(vol.status));
      const volAssign = await ctx.raw(s, 'PUT', '/platform/v1/tenants/' + acme.tenantId + '/volumes/primary', { volumeId: '00000000-0000-7000-8000-00000000f002' }, { host: platformHost });
      ctx.check(`${who}: volume assignment via the platform host refused`, volAssign.status === 401 || volAssign.status === 403, String(volAssign.status));
      const mut = await ctx.raw(s, 'POST', '/platform/v1/tenants/' + acme.tenantId + '/suspend', { reason: 'probe' }, { host: platformHost });
      ctx.check(`${who}: suspend via the platform host refused`, mut.status === 401 || mut.status === 403, String(mut.status));
    }

    // 2. operator token on the platform host works, on a tenant host it has no data access without a grant
    let token = null;
    try {
      token = await operatorToken();
    } catch (e) {
      ctx.check('operator token (dms-platform-cli, run pnpm demo:phase7)', 'warn', e.message);
    }
    if (token) {
      const list = await platformRaw(token, 'GET', '/platform/v1/tenants');
      ctx.check('operator lists tenants on the platform host', list.status === 200, String(list.status));
      const tenantApi = await platformRaw(token, 'GET', '/api/v1/folders/root', undefined, `acme.localhost:${PORT}`);
      ctx.check('operator token on acme without a grant', tenantApi.status === 401 || tenantApi.status === 403, String(tenantApi.status));
      const tenantAdmin = await platformRaw(token, 'GET', '/api/v1/tenant/idps', undefined, `acme.localhost:${PORT}`);
      ctx.check('operator token on acme /tenant/idps without a grant', tenantAdmin.status === 401 || tenantAdmin.status === 403, String(tenantAdmin.status));
      const write = await platformRaw(token, 'PATCH', '/api/v1/tenant', { name: 'x' }, `acme.localhost:${PORT}`);
      ctx.check('operator token cannot PATCH /tenant', write.status === 401 || write.status === 403, String(write.status));
    }

    // 3. globex admin on the tenant admin routes: only globex data; acme grant ids are unknown
    const idps = await ctx.raw(globex.session, 'GET', '/api/v1/tenant/idps');
    ctx.check('globex GET /tenant/idps', idps.status === 200 && !idps.body.includes(acme.tenantId), String(idps.status));
    const t = await ctx.raw(globex.session, 'GET', '/api/v1/tenant');
    ctx.check('globex GET /tenant is globex', t.status === 200 && t.json.slug === 'globex', `${t.status} ${t.json?.slug ?? ''}`);
    const usage = await ctx.raw(globex.session, 'GET', '/api/v1/tenant/usage');
    ctx.check('globex GET /tenant/usage', usage.status === 200 && !usage.body.includes(acme.tenantId), String(usage.status));
    for (const action of ['approve', 'deny', 'revoke']) {
      const r = await ctx.raw(globex.session, 'POST', `/api/v1/tenant/support-access/${randomUUID()}/${action}`, action === 'approve' ? { durationMinutes: 60 } : {});
      ctx.check(`globex ${action} an unknown support grant`, r.status === 404, String(r.status));
    }
    const rows = ctx.psql('dms_platform', `select count(*) from support_access_grant where tenant_id = '${acme.tenantId}' and status = 'approved' and expires_at > now()`);
    if (rows[0] === '0' && token) {
      // No acme grant is active: globex cannot create one either (the route is the tenant's own).
      const g = await ctx.raw(globex.session, 'GET', '/api/v1/tenant/support-access');
      ctx.check('globex support grants contain no acme grant', g.status === 200 && !g.body.includes(acme.tenantId), String(g.status));
    }
  },
};
