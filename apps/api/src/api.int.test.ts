/**
 * API integration (Testcontainers Postgres + local test issuer, no Keycloak):
 * tenant resolution (T0.13), bearer + session auth and cross-tenant rejection (T0.08), folder slice (T0.09),
 * problem+json, health. The real-Keycloak browser flow is covered by tools/dev/phase0-probe.mjs on the stack.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { SessionsService, UsersService } from '@dms/core';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let initech: TestTenant;

const http = () => request(app.getHttpServer());
const host = (t: TestTenant) => `${t.domain}:8080`;

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string, status?: 'active' | 'suspended') =>
    createTestTenant({
      platformUrl: db.url('dms_platform'),
      apiUrl: db.url('dms_api'),
      slug,
      issuer: issuer.issuerFor(`t-${slug}`),
      secretsKey: SECRETS_KEY,
      ...(status ? { status } : {}),
    });
  acme = await mk('acme');
  globex = await mk('globex');
  initech = await mk('initech', 'suspended');
  const env = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    METRICS_ENABLED: 'false',
    DATABASE_URL: db.url('dms_api'),
    DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'),
    KEYCLOAK_PUBLIC_URL: issuer.baseUrl,
    KEYCLOAK_INTERNAL_URL: issuer.baseUrl,
    SECRETS_KEY,
  });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }) });
  await app.init();
});

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

describe('health', () => {
  it('answers on any host', async () => {
    await http().get('/health/live').expect(200, { status: 'ok' });
    const r = await http().get('/health/ready').set('Host', 'whatever.example').expect(200);
    expect(r.body.checks.db.status).toBe('ok');
  });
});

describe('tenant resolution (T0.13)', () => {
  it('unknown host → 404 TENANT_NOT_FOUND problem+json', async () => {
    const r = await http().get('/api/v1/me').set('Host', 'nope.localhost:8080').expect(404);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.body).toMatchObject({ status: 404, code: 'TENANT_NOT_FOUND', type: 'urn:dms:problem:tenant-not-found' });
  });

  it('suspended tenant → 403 TENANT_SUSPENDED', async () => {
    const r = await http().get('/auth/session').set('Host', host(initech)).expect(403);
    expect(r.body.code).toBe('TENANT_SUSPENDED');
  });

  it('platform host serves /platform/v1 only; tenant hosts never serve it', async () => {
    expect((await http().get('/api/v1/me').set('Host', 'platform.localhost:8080').expect(404)).body.code).toBe('NOT_FOUND');
    await http().get('/platform/v1/tenants').set('Host', host(acme)).expect(404);
  });

  it('reserved-looking hosts resolve to nothing', async () => {
    await http().get('/api/v1/me').set('Host', 'admin.localhost').expect(404);
  });
});

describe('auth (T0.08)', () => {
  it('no credentials → 401 problem', async () => {
    const r = await http().get('/api/v1/me').set('Host', host(acme)).expect(401);
    expect(r.body.code).toBe('UNAUTHENTICATED');
    await http().get('/auth/session').set('Host', host(acme)).expect(401);
  });

  it('/auth/login redirects to the Host tenant realm with PKCE', async () => {
    const r = await http().get('/auth/login?returnTo=/browse').set('Host', host(acme)).expect(302);
    const loc = new URL(r.headers.location as string);
    expect(loc.href.startsWith(`${issuer.issuerFor('t-acme')}/protocol/openid-connect/auth`)).toBe(true);
    expect(loc.searchParams.get('redirect_uri')).toBe(`http://${host(acme)}/auth/callback`);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(String(r.headers['set-cookie'])).toMatch(/dms_login=.*HttpOnly/);
  });

  it('a bearer token of the Host tenant works and JIT-provisions the user', async () => {
    const token = await issuer.accessToken('t-acme', { subject: 'alice-sub', name: 'Alice Martin', email: 'alice@acme.test' });
    const me = await http().get('/api/v1/me').set('Host', host(acme)).set('Authorization', `Bearer ${token}`).expect(200);
    expect(me.body).toMatchObject({ user: { displayName: 'Alice Martin', email: 'alice@acme.test' }, tenant: { slug: 'acme', name: acme.name } });
  });

  it('an acme token used on globex → 401 (issuer mismatch)', async () => {
    const token = await issuer.accessToken('t-acme', { subject: 'alice-sub', name: 'Alice Martin' });
    await http().get('/api/v1/folders/root').set('Host', host(globex)).set('Authorization', `Bearer ${token}`).expect(401);
  });

  it('wrong audience, ID tokens and garbage → 401', async () => {
    const wrongAud = await issuer.accessToken('t-acme', { subject: 's', audience: 'other', claims: { azp: 'other' } });
    const idToken = await issuer.accessToken('t-acme', { subject: 's', claims: { typ: 'ID' } });
    for (const t of [wrongAud, idToken, 'not.a.jwt']) {
      await http().get('/api/v1/me').set('Host', host(acme)).set('Authorization', `Bearer ${t}`).expect(401);
    }
  });

  it('a session cookie of acme is unknown on globex; CSRF guards mutations', async () => {
    const users = app.get(UsersService);
    const sessions = app.get(SessionsService);
    const { token, session, userId } = await acme.withTenant(async (trx) => {
      const u = await users.upsertFromIdentity(trx, acme.id, { issuer: acme.issuer, subject: 'bob-sub', email: 'bob@acme.test', displayName: 'Bob Brown', groups: [] });
      return { userId: u.id, ...(await sessions.create(trx, { tenantId: acme.id, userId: u.id, tokens: { accessToken: 'x', accessExpiresAt: Date.now() + 300_000 } })) };
    });
    const cookie = `dms_sid=${token}; dms_csrf=${session.csrfToken}`;
    await acme.grantOnRoot({ type: 'user', id: userId }, 8191); // Phase 2 root: everyone is only Viewer
    const s = await http().get('/auth/session').set('Host', host(acme)).set('Cookie', cookie).expect(200);
    expect(s.body).toMatchObject({ authenticated: true, user: { displayName: 'Bob Brown' }, tenant: { slug: 'acme' } });
    await http().get('/api/v1/me').set('Host', host(globex)).set('Cookie', cookie).expect(401);
    await http().get('/auth/session').set('Host', host(globex)).set('Cookie', cookie).expect(401);
    // mutation without CSRF → 403, with CSRF → reaches the handler (folder created)
    expect((await http().post('/api/v1/folders').set('Host', host(acme)).set('Cookie', cookie).send({ parentId: acme.rootFolderId, name: 'x' }).expect(403)).body.code).toBe('CSRF_TOKEN_INVALID');
    await http().post('/api/v1/folders').set('Host', host(acme)).set('Cookie', cookie).set('X-CSRF-Token', session.csrfToken).send({ parentId: acme.rootFolderId, name: 'x' }).expect(201);
    // logout requires the CSRF header
    await http().post('/auth/logout').set('Host', host(acme)).set('Cookie', cookie).expect(403);
    const out = await http().post('/auth/logout').set('Host', host(acme)).set('Cookie', cookie).set('X-CSRF-Token', session.csrfToken).expect(200);
    expect(out.body.redirectUrl).toContain(`${issuer.issuerFor('t-acme')}/protocol/openid-connect/logout`);
    const logoutAudit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('action', '=', 'auth.logout').execute());
    expect(logoutAudit).toHaveLength(1);
    await http().get('/auth/session').set('Host', host(acme)).set('Cookie', cookie).expect(401);
  });
});

describe('folders (T0.09)', () => {
  const bearer = (t: TestTenant, sub: string) => issuer.accessToken(`t-${t.slug}`, { subject: sub, name: sub });

  it('root is named after the tenant; each tenant sees only its own', async () => {
    const a = await http().get('/api/v1/folders/root').set('Host', host(acme)).set('Authorization', `Bearer ${await bearer(acme, 'a1')}`).expect(200);
    const g = await http().get('/api/v1/folders/root').set('Host', host(globex)).set('Authorization', `Bearer ${await bearer(globex, 'g1')}`).expect(200);
    expect(a.body).toMatchObject({ id: acme.rootFolderId, name: acme.name, parentId: null, path: `/${acme.name}` });
    expect(g.body).toMatchObject({ id: globex.rootFolderId, name: globex.name });
  });

  it("another tenant's folder id is 404 (RLS), not 403", async () => {
    const t = await bearer(globex, 'g1');
    await http().get(`/api/v1/folders/${acme.rootFolderId}`).set('Host', host(globex)).set('Authorization', `Bearer ${t}`).expect(404);
    await http().get(`/api/v1/folders/${acme.rootFolderId}/children`).set('Host', host(globex)).set('Authorization', `Bearer ${t}`).expect(404);
  });

  it('folder with ancestors and paginated children', async () => {
    const { newId } = await import('@dms/contracts');
    const finance = newId();
    await acme.withTenant(async (trx) => {
      const root = await trx.selectFrom('folder').select(['acl_id', 'path']).where('id', '=', acme.rootFolderId).executeTakeFirstOrThrow();
      await trx.insertInto('folder').values({ tenant_id: acme.id, id: finance, parent_id: acme.rootFolderId, name: 'Finance', path: `${root.path}.${finance.replaceAll('-', '')}`, acl_id: root.acl_id }).execute();
      for (const n of ['b', 'A', 'c']) {
        const id = newId();
        await trx.insertInto('folder').values({ tenant_id: acme.id, id, parent_id: finance, name: n, path: `${root.path}.${finance.replaceAll('-', '')}.${id.replaceAll('-', '')}`, acl_id: root.acl_id }).execute();
      }
    });
    const t = `Bearer ${await bearer(acme, 'a1')}`;
    const f = await http().get(`/api/v1/folders/${finance}`).set('Host', host(acme)).set('Authorization', t).expect(200);
    expect(f.body).toMatchObject({ name: 'Finance', parentId: acme.rootFolderId, path: `/${acme.name}/Finance` });
    expect(f.body.ancestors.map((x: { id: string }) => x.id)).toEqual([acme.rootFolderId]);
    const p1 = await http().get(`/api/v1/folders/${finance}/children?limit=2`).set('Host', host(acme)).set('Authorization', t).expect(200);
    expect(p1.body.items.map((i: { name: string }) => i.name)).toEqual(['A', 'b']);
    expect(p1.body.items[0].kind).toBe('folder');
    const p2 = await http().get(`/api/v1/folders/${finance}/children?limit=2&cursor=${p1.body.nextCursor}`).set('Host', host(acme)).set('Authorization', t).expect(200);
    expect(p2.body).toMatchObject({ items: [{ name: 'c' }], nextCursor: null });
    const empty = await http().get(`/api/v1/folders/${acme.rootFolderId}/children`).set('Host', host(globex)).set('Authorization', `Bearer ${await bearer(globex, 'g1')}`).expect(404);
    expect(empty.body.code).toBe('NOT_FOUND');
  });

  it('validation errors are problem+json 400 with field errors', async () => {
    const r = await http().get('/api/v1/folders/not-a-uuid').set('Host', host(acme)).set('Authorization', `Bearer ${await bearer(acme, 'a1')}`).expect(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect(r.body.errors[0].path).toBe('id');
  });
});
