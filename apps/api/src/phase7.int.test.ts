/**
 * Phase 7 CORE integration (Testcontainers Postgres + test issuer + fake Keycloak admin API + SMTP and webhook sinks):
 * platform API auth and isolation (T7.01), provisioning (T7.02), tenant admin API (T7.03), quotas (T7.04),
 * metering webhook (T7.05), suspension (T7.06), support access (T7.07).
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { DatabaseService, PLATFORM_PROVISION, ProvisioningService, signWebhook } from '@dms/core';
import { sql, type Tx } from '@dms/db';
import { createLogger } from '@dms/observability';
import { MemoryJobQueue } from '@dms/queue';
import { MemoryBlobStore } from '@dms/storage';
import { TestIssuer, createTestDatabase, createTestTenant, execAs, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const WEBHOOK_SECRET = 'test-webhook-secret';
const SHA1 = '1'.repeat(64);
const VOLUME = '00000000-0000-7000-8000-00000000f002';
// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let queue: MemoryJobQueue;
const tokens: Record<string, string> = {};

const http = () => request(app.getHttpServer());
const inTenant = <T>(tenantId: string, fn: (trx: Tx) => Promise<T>): Promise<T> => app.get(DatabaseService).db.tx({ tenantId }, fn);
const platform = (who = 'operator') => {
  const auth = (r: request.Test) => r.set('Host', 'platform.localhost:8080').set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (u: string) => auth(http().get(u)),
    post: (u: string) => auth(http().post(u)),
    patch: (u: string) => auth(http().patch(u)),
    put: (u: string) => auth(http().put(u)),
    delete: (u: string) => auth(http().delete(u)),
  };
};
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (u: string) => auth(http().get(u)),
    post: (u: string) => auth(http().post(u)),
    put: (u: string) => auth(http().put(u)),
    patch: (u: string) => auth(http().patch(u)),
    delete: (u: string) => auth(http().delete(u)),
  };
};
const asOperatorOn = (t: TestTenant) => ({
  get: (u: string) => http().get(u).set('Host', t.domain).set('Authorization', `Bearer ${tokens.operator}`),
  post: (u: string) => http().post(u).set('Host', t.domain).set('Authorization', `Bearer ${tokens.operator}`),
});

// ---- fake Keycloak admin API ----

interface KcState {
  realms: Map<string, Record<string, unknown>>;
  users: { id: string; realm: string; email: string; username: string; groups: string[]; requiredActions: string[] }[];
  groups: { id: string; name: string }[];
  emails: { userId: string; actions: string[] }[];
  idps: Map<string, Record<string, unknown>>; // `${realm}/${alias}`
  mappers: Map<string, { id: string; name: string; identityProviderMapper: string; config: Record<string, string> }[]>;
  loggedOut: string[];
  failRealmCreate: boolean;
}
const kc: KcState = { realms: new Map(), users: [], groups: [], emails: [], idps: new Map(), mappers: new Map(), loggedOut: [], failRealmCreate: false };
let kcServer: Server;

function kcHandler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://kc');
  const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers });
    res.end(body !== undefined ? JSON.stringify(body) : undefined);
  };
  let raw = '';
  req.on('data', (c: Buffer) => (raw += c.toString()));
  req.on('end', () => {
    const body = raw && req.headers['content-type']?.includes('json') ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    if (url.pathname === '/realms/master/protocol/openid-connect/token') return send(200, { access_token: 'kc-admin', expires_in: 300 });
    const m = /^\/admin\/realms(?:\/([^/]+))?(\/.*)?$/.exec(url.pathname);
    if (!m) return send(404, { error: 'not found' });
    const realm = m[1];
    const path = m[2] ?? '';
    if (!realm) {
      if (req.method === 'POST') {
        if (kc.failRealmCreate) return send(500, { error: 'boom' });
        kc.realms.set(String(body!.realm), body!);
        return send(201);
      }
      return send(404);
    }
    if (path === '') {
      if (req.method === 'GET') return kc.realms.has(realm) ? send(200, kc.realms.get(realm)) : send(404);
      if (req.method === 'PUT') {
        if (!kc.realms.has(realm)) return send(404);
        kc.realms.set(realm, { ...(kc.realms.get(realm) ?? {}), ...body });
        return send(204);
      }
    }
    if (req.method === 'POST' && path === '/logout-all') {
      kc.loggedOut.push(realm);
      return send(204);
    }
    if (req.method === 'GET' && path === '/clients') return send(200, [{ id: 'client-1' }]);
    if (req.method === 'GET' && /^\/clients\/[^/]+\/client-secret$/.test(path)) return send(200, { value: 'secret' });
    if (req.method === 'GET' && path === '/users') {
      const email = url.searchParams.get('email');
      const username = url.searchParams.get('username');
      return send(
        200,
        kc.users.filter((u) => u.realm === realm && (email ? u.email.toLowerCase() === email.toLowerCase() : u.username === username)).map((u) => ({ id: u.id, email: u.email })),
      );
    }
    if (req.method === 'POST' && path === '/users') {
      const b = body as { email: string; username: string; requiredActions?: string[] };
      if (kc.users.some((u) => u.realm === realm && u.email.toLowerCase() === b.email.toLowerCase())) return send(409, { errorMessage: 'exists' });
      const id = newId();
      kc.users.push({ id, realm, email: b.email, username: b.username, groups: [], requiredActions: b.requiredActions ?? [] });
      return send(201, undefined, { location: `http://kc/admin/realms/${realm}/users/${id}` });
    }
    if (req.method === 'GET' && path === '/groups') return send(200, kc.groups.filter((x) => x.name === url.searchParams.get('search')));
    if (req.method === 'POST' && path === '/groups') {
      kc.groups.push({ id: newId(), name: (body as unknown as { name: string }).name });
      return send(201);
    }
    let g = /^\/users\/([^/]+)\/execute-actions-email$/.exec(path);
    if (req.method === 'PUT' && g) {
      kc.emails.push({ userId: g[1]!, actions: body as unknown as string[] });
      return send(204);
    }
    g = /^\/users\/([^/]+)$/.exec(path);
    if (req.method === 'DELETE' && g) {
      kc.users = kc.users.filter((u) => u.id !== g![1]);
      return send(204);
    }
    g = /^\/identity-provider\/instances(?:\/([^/]+))?(\/mappers(?:\/([^/]+))?)?$/.exec(path);
    if (g) {
      const alias = g[1];
      if (!alias && req.method === 'POST') {
        kc.idps.set(`${realm}/${String(body!.alias)}`, body!);
        return send(201);
      }
      if (alias && !g[2]) {
        const key = `${realm}/${alias}`;
        if (req.method === 'GET') return kc.idps.has(key) ? send(200, kc.idps.get(key)) : send(404);
        if (req.method === 'PUT') {
          kc.idps.set(key, body!);
          return send(204);
        }
        if (req.method === 'DELETE') {
          kc.idps.delete(key);
          return send(204);
        }
      }
      if (alias && g[2]) {
        const key = `${realm}/${alias}`;
        const list = kc.mappers.get(key) ?? [];
        if (req.method === 'GET') return send(200, list);
        if (req.method === 'POST') {
          list.push({ id: newId(), name: String(body!.name), identityProviderMapper: String(body!.identityProviderMapper), config: body!.config as Record<string, string> });
          kc.mappers.set(key, list);
          return send(201);
        }
        if (req.method === 'DELETE') {
          kc.mappers.set(key, list.filter((x) => x.id !== g![3]));
          return send(204);
        }
      }
    }
    if (req.method === 'POST' && path === '/identity-provider/import-config') {
      return send(200, { singleSignOnServiceUrl: 'https://saml.example/sso', idpEntityId: 'https://saml.example/entity' });
    }
    return send(404, { error: `unhandled ${req.method} ${path}` });
  });
}

// ---- SMTP sink and webhook sink ----

const mails: { to: string; subject: string; data: string }[] = [];
let smtp: NetServer;
const hooks: { headers: IncomingMessage['headers']; body: string }[] = [];
let hookServer: Server;

function startSmtp(): Promise<number> {
  smtp = createNetServer((sock) => {
    let data = '';
    let inData = false;
    let to = '';
    sock.write('220 sink ESMTP\r\n');
    sock.on('data', (c: Buffer) => {
      data += c.toString('utf8');
      for (;;) {
        if (inData) {
          const end = data.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const msg = data.slice(0, end);
          data = data.slice(end + 5);
          inData = false;
          const b64 = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(msg)?.[1];
          mails.push({ to, subject: b64 ? Buffer.from(b64, 'base64').toString('utf8') : '', data: msg });
          sock.write('250 queued\r\n');
          continue;
        }
        const i = data.indexOf('\r\n');
        if (i < 0) return;
        const line = data.slice(0, i);
        data = data.slice(i + 2);
        if (/^RCPT TO:/i.test(line)) to = /<([^>]+)>/.exec(line)![1]!;
        if (/^DATA/i.test(line)) {
          inData = true;
          sock.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) sock.write('221 bye\r\n');
        else if (/^EHLO/i.test(line)) sock.write('250 sink\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as AddressInfo).port)));
}

// ---- setup ----

type TenantRow = { id: string; status: string; plan: string; storageUsedBytes: number };
const tenantOf = async (slug: string) => ((await platform().get('/platform/v1/tenants')).body.items as (TenantRow & { slug: string })[]).find((t) => t.slug === slug);
const runProvisionJob = (tenantId: string, retryCount = 0, retryLimit = 4) => app.get(ProvisioningService).runJob(tenantId, { retryCount, retryLimit });

beforeAll(async () => {
  kcServer = createServer(kcHandler);
  await new Promise<void>((r) => kcServer.listen(0, '127.0.0.1', r));
  const kcUrl = `http://127.0.0.1:${(kcServer.address() as AddressInfo).port}`;
  hookServer = createServer((req, res) => {
    let b = '';
    req.on('data', (c: Buffer) => (b += c.toString()));
    req.on('end', () => {
      hooks.push({ headers: req.headers, body: b });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', r));
  const smtpPort = await startSmtp();
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY, adminEmail: 'admin@acme.test' });
  globex = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'globex', issuer: issuer.issuerFor('t-globex'), secretsKey: SECRETS_KEY, adminEmail: 'gina@globex.example' });
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values({ tenant_id: acme.id, sha256: SHA1, volume_id: VOLUME, storage_key: `tenants/${acme.id}/sha256/11/11/${SHA1}`, size_bytes: 1234, mime: 'application/pdf', scan_status: 'clean' as const })
      .execute(),
  );
  const env = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    METRICS_ENABLED: 'false',
    DATABASE_URL: db.url('dms_api'),
    DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'),
    KEYCLOAK_PUBLIC_URL: issuer.baseUrl,
    KEYCLOAK_INTERNAL_URL: issuer.baseUrl,
    KEYCLOAK_ADMIN_URL: kcUrl,
    NOTIFY_SMTP_HOST: '127.0.0.1',
    NOTIFY_SMTP_PORT: String(smtpPort),
    USAGE_WEBHOOK_URL: `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`,
    USAGE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    SECRETS_KEY,
  });
  queue = new MemoryJobQueue();
  app = await createApp({ env, logger: createLogger({ service: 'test', level: (process.env.TEST_LOG as 'silent' | 'error') ?? 'silent' }), pipe: { queue, blobStore: new MemoryBlobStore() } });
  await app.init();
  const op = (roles: string[], sub: string) =>
    issuer.accessToken('platform', { subject: sub, name: `Operator ${sub}`, email: `${sub}@platform.test`, audience: 'dms-console', claims: { azp: 'dms-console', roles } });
  tokens.operator = await op(['platform-operator'], 'op-1');
  tokens.norole = await op([], 'op-2');
  tokens.admin = await issuer.accessToken('t-acme', { subject: 'admin-sub', name: 'Ada Admin', email: 'admin@acme.test' });
  tokens.alice = await issuer.accessToken('t-acme', { subject: 'alice-sub', name: 'Alice', email: 'alice@acme.test' });
  tokens.gina = await issuer.accessToken('t-globex', { subject: 'gina-sub', name: 'Gina', email: 'gina@globex.example' });
  for (const [who, t] of [['admin', acme], ['alice', acme], ['gina', globex]] as const) await as(who, t).get('/api/v1/me').expect(200);
  // Test tenants are created directly in the database: give them their plan quota like provisioning does.
  for (const slug of ['acme', 'globex']) await platform().patch(`/platform/v1/tenants/${(await tenantOf(slug))!.id}`).send({ plan: 'standard' }).expect(200);
}, 180_000);

afterAll(async () => {
  const t0 = Date.now();
  const lap = (what: string) => process.env.TEST_TIMING && console.error(`afterAll ${what} ${Date.now() - t0}ms`);
  await app?.close();
  lap('app');
  await issuer?.stop();
  lap('issuer');
  for (const s of [kcServer, hookServer]) {
    s.closeAllConnections();
    s.close();
  }
  smtp.close();
  await db?.drop();
  lap('drop');
  await stopTestDatabases();
  lap('stop');
}, 60_000);

describe('platform API: authentication and isolation (T7.01)', () => {
  it('needs a platform-realm token with the platform-operator role', async () => {
    await http().get('/platform/v1/me').set('Host', 'platform.localhost').expect(401);
    await platform('admin').get('/platform/v1/me').expect(401); // a tenant token
    await platform('norole').get('/platform/v1/me').expect(403);
    const me = await platform().get('/platform/v1/me').expect(200);
    expect(me.body.roles).toContain('platform-operator');
  });

  it('is served on the platform host only, and the platform host serves nothing else', async () => {
    await as('admin').get('/platform/v1/tenants').expect(404);
    await http().get('/api/v1/me').set('Host', 'platform.localhost').set('Authorization', `Bearer ${tokens.operator}`).expect(404);
  });

  it('rejects a platform token on a tenant route (no support grant)', async () => {
    await asOperatorOn(acme).get('/api/v1/me').expect(401);
  });

  it('lists the plans', async () => {
    const r = await platform().get('/platform/v1/plans').expect(200);
    expect(r.body.items.map((p: { id: string }) => p.id)).toEqual(['trial', 'standard', 'enterprise']);
  });

  it('lists tenants with status, domain, plan and storage used', async () => {
    const a = await tenantOf('acme');
    expect(a).toMatchObject({ status: 'active', plan: 'standard', storageUsedBytes: 1234 });
  });
});

describe('provisioning (T7.02)', () => {
  let tenantId: string;

  it('POST /tenants answers 202 provisioning and queues a job; bad slugs and duplicates are refused', async () => {
    const r = await platform().post('/platform/v1/tenants').send({ slug: 'initech', name: 'Initech', plan: 'trial', adminEmail: 'ian@initech.test' }).expect(202);
    expect(r.body).toMatchObject({ slug: 'initech', status: 'provisioning', domain: 'initech.localhost', plan: 'trial' });
    tenantId = r.body.id;
    expect(queue.jobsOf(PLATFORM_PROVISION.name).map((j) => JSON.stringify(j.data))).toEqual([expect.stringContaining(tenantId)]);
    await platform().post('/platform/v1/tenants').send({ slug: 'initech', name: 'Again', adminEmail: 'x@y.test' }).expect(409);
    await platform().post('/platform/v1/tenants').send({ slug: 'www', name: 'Reserved', adminEmail: 'x@y.test' }).expect(400);
    await platform().post('/platform/v1/tenants').send({ slug: 'nope', name: 'Nope', plan: 'platinum', adminEmail: 'x@y.test' }).expect(400);
    // a provisioning tenant is not served yet
    await http().get('/api/v1/me').set('Host', 'initech.localhost').expect(404);
  });

  it('the job creates the realm, seeds the workspace, invites the first admin (TOTP required) and activates', async () => {
    await runProvisionJob(tenantId);
    expect((await tenantOf('initech'))!.status).toBe('active');
    expect(kc.realms.has('t-initech')).toBe(true);
    const admin = kc.users.find((u) => u.email === 'ian@initech.test')!;
    expect(admin.requiredActions).toEqual(['UPDATE_PASSWORD', 'CONFIGURE_TOTP']);
    expect(kc.emails.find((e) => e.userId === admin.id)?.actions).toEqual(['UPDATE_PASSWORD', 'CONFIGURE_TOTP']);
    const mail = mails.find((m) => m.to === 'ian@initech.test')!;
    expect(mail.subject).toBe('Your Initech workspace is ready');
    expect(mail.data).toContain('initech.localhost');
    // seeded in the tenant's context: root folder named after the tenant, system roles, default stamps
    const seeded = await inTenant(tenantId, async (trx) => ({
      root: await trx.selectFrom('folder').select('name').where('parent_id', 'is', null).execute(),
      roles: (await trx.selectFrom('role').select('key').execute()).map((r) => r.key).sort(),
      stamps: Number((await sql<{ n: string }>`select count(*)::text as n from stamp`.execute(trx)).rows[0]!.n),
    }));
    expect(seeded.root.map((r) => r.name)).toEqual(['Initech']);
    expect(seeded.roles).toEqual(['admin', 'auditor', 'indexer', 'records-manager']);
    expect(seeded.stamps).toBeGreaterThanOrEqual(4);
    const detail = (await platform().get(`/platform/v1/tenants/${tenantId}`).expect(200)).body;
    expect(detail.provisioning.steps).toEqual(expect.arrayContaining(['realm', 'kms', 'seed', 'invite', 'active']));
    expect(detail.quota.storageBytes).toBe(1073741824); // trial plan
    const audit = (await platform().get(`/platform/v1/audit?tenantId=${tenantId}`).expect(200)).body.items.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['tenant.created', 'tenant.provisioned']));
  });

  it('is idempotent: a second run changes nothing and does not invite again', async () => {
    const users = kc.users.length;
    const sent = mails.length;
    await app.get(ProvisioningService).execute(tenantId);
    expect(kc.users.length).toBe(users);
    expect(mails.length).toBe(sent);
  });

  it('a failing job is retried, ends `failed` on the last attempt, and an operator can retry it', async () => {
    kc.failRealmCreate = true;
    const r = await platform().post('/platform/v1/tenants').send({ slug: 'hooli', name: 'Hooli', plan: 'trial', adminEmail: 'gavin@hooli.test' }).expect(202);
    await expect(runProvisionJob(r.body.id, 0, 4)).rejects.toThrow();
    let detail = (await platform().get(`/platform/v1/tenants/${r.body.id}`).expect(200)).body;
    expect(detail.status).toBe('provisioning');
    expect(detail.provisioning.attempts).toBe(1);
    expect(detail.provisioning.error).toBeTruthy();
    await expect(runProvisionJob(r.body.id, 4, 4)).rejects.toThrow();
    detail = (await platform().get(`/platform/v1/tenants/${r.body.id}`).expect(200)).body;
    expect(detail.status).toBe('failed');
    kc.failRealmCreate = false;
    await platform().post(`/platform/v1/tenants/${r.body.id}/retry-provisioning`).expect(202);
    await runProvisionJob(r.body.id);
    expect((await tenantOf('hooli'))!.status).toBe('active');
    await platform().post(`/platform/v1/tenants/${r.body.id}/retry-provisioning`).expect(409);
  });
});

describe('quotas and metering (T7.04, T7.05)', () => {
  it('GET /tenant/usage reports usage against the plan, and needs admin.tenant', async () => {
    await as('alice').get('/api/v1/tenant/usage').expect(403);
    const u = (await as('admin').get('/api/v1/tenant/usage').expect(200)).body;
    expect(u.plan).toBe('standard');
    expect(u.usage.storageBytes).toBe(1234);
    expect(u.meters.find((m: { metric: string }) => m.metric === 'storageBytes').limit).toBe(107374182400);
  });

  it('storage quota: POST /uploads over the limit is 422 QUOTA_EXCEEDED with the limit; a smaller file passes', async () => {
    const acmeId = (await tenantOf('acme'))!.id;
    await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: { storageBytes: 20 * 1024 * 1024 } }).expect(200);
    const big = await as('alice').post('/api/v1/uploads').set('Idempotency-Key', randomUUID()).send({ filename: 'big.pdf', size: 25 * 1024 * 1024, contentType: 'application/pdf' }).expect(422);
    expect(big.body.code).toBe('QUOTA_EXCEEDED');
    expect(big.body.detail).toContain('20 MB');
    expect(big.body.limit).toMatchObject({ metric: 'storageBytes', limit: 20 * 1024 * 1024, used: 1234 });
    await as('alice').post('/api/v1/uploads').set('Idempotency-Key', randomUUID()).send({ filename: 'ok.pdf', size: 1024, contentType: 'application/pdf' }).expect(201);
    expect((await as('admin').get('/api/v1/tenant/usage').expect(200)).body.quota.storageBytes).toBe(20 * 1024 * 1024);
    const d = (await platform().get(`/platform/v1/tenants/${acmeId}`).expect(200)).body;
    expect(d.overrides).toEqual({ storageBytes: 20 * 1024 * 1024 });
    // quotaOverrides replaces the set: {} follows the plan again.
    const cleared = (await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: {} }).expect(200)).body;
    expect(cleared.overrides).toEqual({});
    expect(cleared.quota.storageBytes).not.toBe(20 * 1024 * 1024);
  });

  it('user cap: JIT login and invitations are refused over the limit', async () => {
    const acmeId = (await tenantOf('acme'))!.id;
    const users = Number((await acme.withTenant((trx) => sql<{ n: string }>`select count(*)::text as n from "user" where status = 'active'`.execute(trx))).rows[0]!.n);
    await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: { users } }).expect(200);
    const newcomer = await issuer.accessToken('t-acme', { subject: 'newbie-sub', name: 'Newbie', email: 'newbie@acme.test' });
    const r = await http().get('/api/v1/me').set('Host', acme.domain).set('Authorization', `Bearer ${newcomer}`).expect(422);
    expect(r.body).toMatchObject({ code: 'QUOTA_EXCEEDED', limit: { metric: 'users', limit: users } });
    const inv = await as('admin').post('/api/v1/users/invitations').send({ email: 'late@acme.test' }).expect(422);
    expect(inv.body.code).toBe('QUOTA_EXCEEDED');
    await as('alice').get('/api/v1/me').expect(200); // known users still sign in
    await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: { users: 100 } }).expect(200);
  });

  it('rate limit: a tenant over its per-minute budget gets 429 with Retry-After; other tenants are unaffected', async () => {
    const globexId = (await tenantOf('globex'))!.id;
    await platform().patch(`/platform/v1/tenants/${globexId}`).send({ quotaOverrides: { apiRatePerMinute: 3 } }).expect(200);
    const codes: number[] = [];
    let retry: string | undefined;
    for (let i = 0; i < 6; i++) {
      const r = await as('gina', globex).get('/api/v1/me');
      codes.push(r.status);
      if (r.status === 429) retry = r.headers['retry-after'];
    }
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(2);
    expect(Number(retry)).toBeGreaterThan(0);
    await as('alice').get('/api/v1/me').expect(200);
    await platform().patch(`/platform/v1/tenants/${globexId}`).send({ quotaOverrides: { apiRatePerMinute: 6000 } }).expect(200);
  });

  it('metering fills tenant_usage_daily, raises the 80% warning once, and sends signed webhooks', async () => {
    const acmeId = (await tenantOf('acme'))!.id;
    await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: { storageBytes: 1500 } }).expect(200); // 1234 / 1500 = 82%
    hooks.length = 0;
    const r = await platform().post('/platform/v1/usage/meter').send({}).expect(200);
    expect(r.body).toMatchObject({ webhook: true, failed: 0 });
    expect(r.body.reported).toBeGreaterThanOrEqual(3);
    const slugs = hooks.map((h) => (JSON.parse(h.body) as { payload: { slug: string } }).payload.slug);
    expect(slugs).toEqual(expect.arrayContaining(['acme', 'globex', 'initech']));
    for (const h of hooks) {
      const sig = String(h.headers['x-dms-signature']);
      const t = Number(/t=(\d+)/.exec(sig)![1]);
      expect(sig).toBe(signWebhook(WEBHOOK_SECRET, h.body, t));
      expect(h.headers['x-dms-event']).toBe('tenant.usage_reported');
    }
    const acmeHook = JSON.parse(hooks.find((h) => h.body.includes('"slug":"acme"'))!.body) as { type: string; payload: { storageBytes: number; plan: string } };
    expect(acmeHook).toMatchObject({ type: 'tenant.usage_reported', payload: { storageBytes: 1234, plan: 'standard' } });
    const usage = (await platform().get(`/platform/v1/tenants/${acmeId}/usage?days=7`).expect(200)).body.items;
    expect(usage.at(-1)).toMatchObject({ storageBytes: 1234 });
    const warnings = async () =>
      (await acme.withTenant((trx) => sql<{ n: string }>`select count(*)::text as n from outbox_event where type = 'tenant.quota_warning'`.execute(trx))).rows[0]!.n;
    expect(await warnings()).toBe('1');
    await platform().post('/platform/v1/usage/meter').send({}).expect(200);
    expect(await warnings()).toBe('1'); // once until usage drops under 80%
    await platform().patch(`/platform/v1/tenants/${acmeId}`).send({ quotaOverrides: { storageBytes: 107374182400 } }).expect(200);
  });
});

describe('suspension (T7.06)', () => {
  it('revokes sessions, answers 403 TENANT_SUSPENDED for that tenant only, and reactivates', async () => {
    const t = (await tenantOf('globex'))!;
    await globex.withTenant((trx) =>
      sql`insert into web_session (tenant_id, id, token_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at)
          select tenant_id, gen_random_uuid(), gen_random_bytes(32), id, 'c', now() + interval '1 hour', now() + interval '1 hour' from "user" limit 1`.execute(trx),
    );
    const before = await globex.withTenant((trx) => sql<{ n: string }>`select count(*)::text as n from web_session`.execute(trx));
    expect(before.rows[0]!.n).toBe('1');
    const r = await platform().post(`/platform/v1/tenants/${t.id}/suspend`).send({ reason: 'unpaid invoice' }).expect(200);
    expect(r.body.status).toBe('suspended');
    expect(kc.loggedOut).toContain('t-globex');
    const sessions = await globex.withTenant((trx) => sql<{ n: string }>`select count(*)::text as n from web_session`.execute(trx));
    expect(sessions.rows[0]!.n).toBe('0');
    const denied = await as('gina', globex).get('/api/v1/me').expect(403);
    expect(denied.body.code).toBe('TENANT_SUSPENDED');
    await as('alice').get('/api/v1/me').expect(200);
    expect((await platform().get(`/platform/v1/tenants/${t.id}`).expect(200)).body).toMatchObject({ status: 'suspended', suspendedReason: 'unpaid invoice' });
    await platform().post(`/platform/v1/tenants/${t.id}/suspend`).send({ reason: 'again' }).expect(200); // idempotent
    await platform().post(`/platform/v1/tenants/${t.id}/reactivate`).expect(200);
    await as('gina', globex).get('/api/v1/me').expect(200);
    const audit = (await platform().get(`/platform/v1/audit?tenantId=${t.id}`).expect(200)).body.items.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['tenant.suspended', 'tenant.reactivated']));
  });
});

describe('support access (T7.07)', () => {
  let grant: string;

  it('the operator requests, the tenant admin approves for a window, the operator reads read-only, both audits record it', async () => {
    const acmeId = (await tenantOf('acme'))!.id;
    const req = await platform().post(`/platform/v1/tenants/${acmeId}/support-grants`).send({ reason: 'ticket 42' }).expect(201);
    grant = req.body.id;
    expect(req.body.status).toBe('requested');
    await asOperatorOn(acme).get('/api/v1/folders/root').expect(401); // not approved yet
    const list = (await as('admin').get('/api/v1/tenant/support-access').expect(200)).body.items;
    expect(list[0]).toMatchObject({ id: grant, reason: 'ticket 42', status: 'requested' });
    await as('alice').post(`/api/v1/tenant/support-access/${grant}/approve`).send({ durationMinutes: 60 }).expect(403);
    const ok = await as('admin').post(`/api/v1/tenant/support-access/${grant}/approve`).send({ durationMinutes: 60 }).expect(200);
    expect(ok.body.status).toBe('approved');
    expect(new Date(ok.body.expiresAt).getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
    await asOperatorOn(acme).get('/api/v1/folders/root').expect(200);
    const write = await asOperatorOn(acme).post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'nope' }).expect(403);
    expect(write.body.code).toBe('SUPPORT_ACCESS_READ_ONLY');
    await asOperatorOn(acme).get('/api/v1/tenant').expect(403); // no admin permissions
    await asOperatorOn(globex).get('/api/v1/folders/root').expect(401); // another tenant
    const tenantAudit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action']).where('resource_type', '=', 'support_access').execute());
    expect(tenantAudit.map((a) => a.action)).toEqual(expect.arrayContaining(['support_access.requested', 'support_access.approved', 'support_access.session_started']));
    const platformAudit = (await platform().get(`/platform/v1/audit?tenantId=${acmeId}`).expect(200)).body.items.map((e: { action: string }) => e.action);
    expect(platformAudit).toEqual(expect.arrayContaining(['support_access.requested', 'support_access.approved', 'support_access.session_started']));
  });

  it('ends on revoke and on expiry', async () => {
    await as('admin').post(`/api/v1/tenant/support-access/${grant}/revoke`).expect(200);
    await asOperatorOn(acme).get('/api/v1/folders/root').expect(401);
    const acmeId = (await tenantOf('acme'))!.id;
    const g2 = (await platform().post(`/platform/v1/tenants/${acmeId}/support-grants`).send({ reason: 'second look' }).expect(201)).body.id;
    await as('admin').post(`/api/v1/tenant/support-access/${g2}/approve`).send({ durationMinutes: 5 }).expect(200);
    await asOperatorOn(acme).get('/api/v1/folders/root').expect(200);
    await execAs(db, 'dms_platform', `update support_access_grant set expires_at = now() - interval '1 minute' where id = $1`, [g2]);
    await asOperatorOn(acme).get('/api/v1/folders/root').expect(401);
    const all = (await platform().get('/platform/v1/support-grants').expect(200)).body.items;
    expect(all.find((g: { id: string }) => g.id === g2).status).toBe('expired');
    await as('admin').post(`/api/v1/tenant/support-access/${g2}/deny`).expect(409);
  });
});

describe('tenant admin API (T7.03)', () => {
  it('settings, rename and logo (public once uploaded; invalid images refused)', async () => {
    await as('alice').get('/api/v1/tenant').expect(403);
    expect((await as('admin').get('/api/v1/tenant').expect(200)).body).toMatchObject({ slug: 'acme', domain: 'acme.localhost', branding: { hasLogo: false } });
    await http().get('/api/v1/tenant/logo').set('Host', acme.domain).expect(404);
    await as('admin').put('/api/v1/tenant/logo').send({ contentType: 'image/png', dataBase64: Buffer.from('not a png').toString('base64') }).expect(400);
    await as('admin').put('/api/v1/tenant/logo').send({ contentType: 'image/svg+xml', dataBase64: Buffer.from('<svg xmlns="x"><script>alert(1)</script></svg>').toString('base64') }).expect(400);
    const up = await as('admin').put('/api/v1/tenant/logo').send({ contentType: 'image/png', dataBase64: PNG.toString('base64') }).expect(200);
    expect(up.body.branding.hasLogo).toBe(true);
    const logo = await http().get('/api/v1/tenant/logo').set('Host', acme.domain).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(logo.status).toBe(200);
    expect(logo.headers['content-type']).toContain('image/png');
    expect((logo.body as Buffer).equals(PNG)).toBe(true);
    await as('admin').delete('/api/v1/tenant/logo').expect(200);
  });

  it('renames the workspace and keeps the realm display name in step', async () => {
    kc.realms.set('t-acme', { realm: 't-acme', displayName: 'Acme Corp' });
    await as('admin').patch('/api/v1/tenant').send({ name: 'Acme Industries' }).expect(200);
    expect(kc.realms.get('t-acme')!.displayName).toBe('Acme Industries');
    await as('admin').patch('/api/v1/tenant').send({ name: 'Acme Corp' }).expect(200);
  });

  it('OIDC identity provider: test, create, list, update, mappers, delete (secrets never returned)', async () => {
    kc.realms.set('t-acme', { realm: 't-acme', displayName: 'Acme Corp' });
    const ext = issuer.issuerFor('ext-acme');
    await as('alice').get('/api/v1/tenant/idps').expect(403);
    const test = await as('admin').post('/api/v1/tenant/idps/test').send({ config: { kind: 'oidc', issuer: ext } }).expect(200);
    expect(test.body.ok).toBe(true);
    const dead = await as('admin')
      .post('/api/v1/tenant/idps')
      .send({ alias: 'dead', displayName: 'Dead', config: { kind: 'oidc', issuer: 'http://127.0.0.1:1/realms/x', clientId: 'c', clientSecret: 's' } })
      .expect(422);
    expect(dead.body.code).toBe('IDP_UNREACHABLE');
    expect((await as('admin').post('/api/v1/tenant/idps/test').send({ config: { kind: 'oidc', issuer: 'http://127.0.0.1:1/realms/x' } }).expect(200)).body.ok).toBe(false);
    const created = await as('admin').post('/api/v1/tenant/idps').send({ alias: 'acme-sso', displayName: 'Acme SSO', config: { kind: 'oidc', issuer: ext, clientId: 'dms', clientSecret: 'shh' } }).expect(201);
    expect(created.body).toMatchObject({ alias: 'acme-sso', kind: 'oidc', enabled: true, managesUsers: false, config: { issuer: ext, clientId: 'dms' } });
    expect(JSON.stringify(created.body)).not.toContain('shh');
    expect((kc.idps.get('t-acme/acme-sso')!.config as Record<string, string>).clientSecret).toBe('shh');
    await as('admin').post('/api/v1/tenant/idps').send({ alias: 'acme-sso', displayName: 'Dup', config: { kind: 'oidc', issuer: ext, clientId: 'dms', clientSecret: 'x' } }).expect(409);
    expect((await as('admin').post('/api/v1/tenant/idps/acme-sso/test').expect(200)).body.ok).toBe(true);
    const upd = await as('admin').patch('/api/v1/tenant/idps/acme-sso').send({ displayName: 'Acme Single Sign-On', config: { kind: 'oidc', issuer: ext, clientId: 'dms2' } }).expect(200);
    expect(upd.body).toMatchObject({ displayName: 'Acme Single Sign-On', config: { clientId: 'dms2' } });
    expect((kc.idps.get('t-acme/acme-sso')!.config as Record<string, string>).clientSecret).toBe('shh'); // kept
    const mapped = await as('admin')
      .put('/api/v1/tenant/idps/acme-sso/mappers')
      .send({ mappers: [{ name: 'dept', kind: 'attribute', claim: 'department', userAttribute: 'department' }, { name: 'finance', kind: 'group', claim: 'groups', value: '^Finance$', group: 'finance' }] })
      .expect(200);
    expect(mapped.body.mappers).toHaveLength(2);
    expect(kc.mappers.get('t-acme/acme-sso')!.map((m) => m.identityProviderMapper)).toEqual(['oidc-user-attribute-idp-mapper', 'oidc-advanced-group-idp-mapper']);
    expect(kc.mappers.get('t-acme/acme-sso')![1]!.config.group).toBe('/finance');
    expect((await as('admin').get('/api/v1/tenant/idps').expect(200)).body.items).toHaveLength(1);
    // an IdP that does not manage users leaves local invitations available; one that does refuses them
    await as('admin').post('/api/v1/users/invitations').send({ email: 'local@acme.test' }).expect(201);
    await as('admin').patch('/api/v1/tenant/idps/acme-sso').send({ managesUsers: true }).expect(200);
    expect((await as('admin').post('/api/v1/users/invitations').send({ email: 'local2@acme.test' }).expect(422)).body.code).toBe('EXTERNAL_IDP_MANAGED');
    await as('admin').delete('/api/v1/tenant/idps/acme-sso').expect(204);
    expect(kc.idps.has('t-acme/acme-sso')).toBe(false);
    await as('admin').get('/api/v1/tenant/idps/acme-sso').expect(404);
  });

  it('SAML identity provider from an SSO URL and certificate', async () => {
    const r = await as('admin')
      .post('/api/v1/tenant/idps')
      .send({ alias: 'okta-saml', displayName: 'Okta', config: { kind: 'saml', singleSignOnUrl: 'https://okta.example/sso', signingCertificate: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----' } })
      .expect(201);
    expect(r.body.kind).toBe('saml');
    const cfg = kc.idps.get('t-acme/okta-saml')!.config as Record<string, string>;
    expect(cfg).toMatchObject({ singleSignOnServiceUrl: 'https://okta.example/sso', signingCertificate: 'MIIB', validateSignature: 'true' });
    await as('admin').delete('/api/v1/tenant/idps/okta-saml').expect(204);
  });

  it('every change is in the tenant audit log', async () => {
    const actions = (await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').execute())).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['idp.created', 'idp.updated', 'idp.mappers_changed', 'idp.deleted', 'tenant.updated', 'tenant.logo_changed']));
  });
});

describe('platform volumes (T7.22)', () => {
  it('lists, creates, assigns to a tenant (audited), unassigns; the tenant volume registry follows', async () => {
    const acmeId = (await tenantOf('acme'))!.id;
    const list = (await platform().get('/platform/v1/volumes').expect(200)).body.items as { id: string; role: string; isDefault: boolean }[];
    expect(list.filter((v) => v.isDefault).map((v) => v.role).sort()).toEqual(['primary', 'quarantine', 'staging', 'derived'].sort());
    await platform('admin').get('/platform/v1/volumes').expect(401); // a tenant token
    await as('admin').get('/platform/v1/volumes').expect(404); // not served on tenant hosts

    const v = (await platform().post('/platform/v1/volumes').send({ name: 'primary-eu', role: 'primary', bucket: 'dms-primary-eu' }).expect(201)).body;
    expect(v).toMatchObject({ name: 'primary-eu', role: 'primary', isDefault: false, status: 'active', tenantCount: 0 });
    await platform().post('/platform/v1/volumes').send({ name: 'primary-eu', role: 'primary', bucket: 'x-bucket' }).expect(409);
    await platform().post('/platform/v1/volumes').send({ name: 'bad', role: 'primary', bucket: 'Not_A_Bucket' }).expect(400);

    // wrong role, unknown tenant
    await platform().put(`/platform/v1/tenants/${acmeId}/volumes/derived`).send({ volumeId: v.id }).expect(400);
    await platform().put(`/platform/v1/tenants/${randomUUID()}/volumes/primary`).send({ volumeId: v.id }).expect(404);
    const assigned = (await platform().put(`/platform/v1/tenants/${acmeId}/volumes/primary`).send({ volumeId: v.id }).expect(200)).body.items;
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toMatchObject({ role: 'primary', volume: { id: v.id, bucket: 'dms-primary-eu' } });
    expect((await platform().get('/platform/v1/volumes').expect(200)).body.items.find((x: { id: string }) => x.id === v.id).tenantCount).toBe(1);

    // the tenant side resolves the mapping (read through volume_info), another tenant keeps the default
    const mapped = await inTenant(acmeId, (trx) => trx.selectFrom('tenant_volume as tv').innerJoin('volume_info as vi', 'vi.id', 'tv.volume_id').select('vi.bucket').where('tv.role', '=', 'primary').execute());
    expect(mapped.map((r) => r.bucket)).toEqual(['dms-primary-eu']);
    expect(await inTenant(globex.id, (trx) => trx.selectFrom('tenant_volume').select('id').execute())).toHaveLength(0);

    // a retired volume takes no tenants; a default volume cannot be retired
    const w = (await platform().post('/platform/v1/volumes').send({ name: 'primary-old', role: 'primary', bucket: 'dms-primary-old' }).expect(201)).body;
    await platform().patch(`/platform/v1/volumes/${w.id}`).send({ status: 'retired' }).expect(200);
    await platform().put(`/platform/v1/tenants/${acmeId}/volumes/primary`).send({ volumeId: w.id }).expect(409);
    await platform().patch(`/platform/v1/volumes/${VOLUME}`).send({ status: 'read_only' }).expect(409);

    expect((await platform().delete(`/platform/v1/tenants/${acmeId}/volumes/primary`).expect(200)).body.items).toHaveLength(0);
    await platform().delete(`/platform/v1/tenants/${acmeId}/volumes/primary`).expect(404);

    const audit = (await platform().get(`/platform/v1/audit?tenantId=${acmeId}&limit=50`).expect(200)).body.items as { action: string }[];
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['tenant.volume_assigned', 'tenant.volume_unassigned']));
    const all = (await platform().get('/platform/v1/audit?limit=100').expect(200)).body.items as { action: string }[];
    expect(all.filter((a) => a.action === 'volume.created')).toHaveLength(2);
  });
});

describe('tenant isolation of the new routes', () => {
  it('a tenant admin token is useless on another tenant and on the platform host', async () => {
    await http().get('/api/v1/tenant').set('Host', globex.domain).set('Authorization', `Bearer ${tokens.admin}`).expect(401);
    await http().get('/api/v1/tenant/usage').set('Host', globex.domain).set('Authorization', `Bearer ${tokens.admin}`).expect(401);
    await http().get('/platform/v1/tenants').set('Host', 'platform.localhost').set('Authorization', `Bearer ${tokens.admin}`).expect(401);
    // globex's own admin sees its own settings only
    expect((await as('gina', globex).get('/api/v1/tenant').expect(200)).body.slug).toBe('globex');
  });
});
