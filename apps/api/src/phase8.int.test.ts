/**
 * Phase 8 CORE integration: the SSE stream `GET /me/stream` (T8.01) with the real NOTIFY channel, per-user filtering and
 * tenant isolation; OCR language settings on the tenant and folders (T8.02).
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames } from '@dms/domain/rights';
import { DatabaseService, RealtimeNotifier, REALTIME_CHANNEL, resolveOcrLanguage, CoreOcrSettings } from '@dms/core';
import { sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { PgBossJobQueue } from '@dms/queue';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port = 0;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const folders: Record<string, string> = {};
let financeAcl = '';

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    patch: (url: string) => auth(http().patch(url)),
    put: (url: string) => auth(http().put(url)),
  };
};

interface Sse {
  status: number;
  headers: IncomingMessage['headers'];
  events: { id?: string; event: string; data: unknown }[];
  waitFor(event: string, ms?: number): Promise<{ event: string; data: Record<string, unknown> }>;
  close(): void;
}
function openStream(who: string, t: TestTenant = acme, extra: Record<string, string> = {}): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const events: Sse['events'] = [];
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/v1/me/stream', headers: { Host: `${t.domain}:8080`, Authorization: `Bearer ${tokens[who]}`, Accept: 'text/event-stream', ...extra } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const f: Record<string, string> = {};
          for (const line of block.split('\n')) {
            const k = line.indexOf(':');
            if (k > 0) f[line.slice(0, k)] = line.slice(k + 1).trim();
          }
          if (f.event) events.push({ id: f.id, event: f.event, data: f.data ? JSON.parse(f.data) : null });
        }
      });
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        events,
        close: () => req.destroy(),
        async waitFor(event, ms = 5000) {
          const until = Date.now() + ms;
          for (;;) {
            const e = events.find((x) => x.event === event);
            if (e) return e as { event: string; data: Record<string, unknown> };
            if (Date.now() > until) throw new Error(`no ${event} event; got ${events.map((x) => x.event).join(',')}`);
            await new Promise((r) => setTimeout(r, 25));
          }
        },
      });
    });
    req.on('error', (e) => (e as NodeJS.ErrnoException).code === 'ECONNRESET' || reject(e));
    req.end();
  });
}
const notify = (tenantId: string, notice: Record<string, unknown>) =>
  app.get(DatabaseService).db.tx({ tenantId }, (trx) => sql`select pg_notify(${REALTIME_CHANNEL}, ${JSON.stringify({ t: tenantId, ...notice })})`.execute(trx));
const quiet = (ms = 700) => new Promise((r) => setTimeout(r, ms));

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY, adminEmail: 'admin@acme.test' });
  globex = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'globex', issuer: issuer.issuerFor('t-globex'), secretsKey: SECRETS_KEY, adminEmail: 'gina@globex.example' });
  const env = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    METRICS_ENABLED: 'false',
    DATABASE_URL: db.url('dms_api'),
    DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'),
    KEYCLOAK_PUBLIC_URL: issuer.baseUrl,
    KEYCLOAK_INTERNAL_URL: issuer.baseUrl,
    KEYCLOAK_ADMIN_URL: issuer.baseUrl,
    SECRETS_KEY,
  });
  const boss = PgBossJobQueue.fromConnection({ connectionString: db.url('dms_worker'), createSchema: false, supervise: false });
  await boss.start();
  await boss.stop({ graceful: false });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: { submitCheckin: async () => ({ ingestJobId: newId() }) } } });
  await app.init();
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
  for (const [who, name, email, gs, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...gs] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  const groups: Record<string, string> = {};
  await acme.withTenant(async (trx) => {
    for (const g of await trx.selectFrom('group').select(['id', 'name']).execute()) groups[g.name] = g.id;
  });
  const adminRole = await acme.withTenant(async (trx) => (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id);
  const rights = toWireNames(PRESETS.owner);
  folders.finance = (await as('admin').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Finance' }).expect(201)).body.id;
  const etag = (await as('admin').get(`/api/v1/folders/${folders.finance}/acl`).expect(200)).headers.etag as string;
  await as('admin')
    .put(`/api/v1/folders/${folders.finance}/acl`)
    .set('If-Match', etag)
    .send({ inherit: false, entries: [{ principalType: 'group', principalId: groups.finance!, rights }, { principalType: 'role', principalId: adminRole, rights }] })
    .expect(200);
  financeAcl = await acme.withTenant(async (trx) => (await trx.selectFrom('folder').select('acl_id').where('id', '=', folders.finance!).executeTakeFirstOrThrow()).acl_id);
}, 600_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

describe('GET /me/stream (T8.01)', () => {
  it('is an unbuffered event stream with a ready event; anonymous callers get 401', async () => {
    const s = await openStream('alice');
    expect(s.status).toBe(200);
    expect(s.headers['content-type']).toContain('text/event-stream');
    expect(s.headers['x-accel-buffering']).toBe('no');
    expect(s.headers['cache-control']).toContain('no-transform');
    expect((await s.waitFor('ready')).data).toMatchObject({ heartbeatSeconds: 25 });
    s.close();
    await http().get('/api/v1/me/stream').set('Host', `${acme.domain}:8080`).expect(401);
  });

  it('a reconnect with Last-Event-ID is told to resync', async () => {
    const s = await openStream('alice', acme, { 'Last-Event-ID': 'x-5' });
    expect((await s.waitFor('resync')).data).toEqual({ reason: 'reconnected' });
    s.close();
  });

  it('ingest updates reach the submitter and pipeline admins only, never another tenant', async () => {
    const [alice, ivan, admin, gina] = await Promise.all([openStream('alice'), openStream('ivan'), openStream('admin'), openStream('gina', globex)]);
    await Promise.all([alice.waitFor('ready'), ivan.waitFor('ready'), admin.waitFor('ready'), gina.waitFor('ready')]);
    const jobId = newId();
    await notify(acme.id, { k: 'ingest', e: 'stage_changed', j: jobId, u: ids.alice, s: 'ocr', st: 'running', d: null });
    expect((await alice.waitFor('ingest.updated')).data).toEqual({ jobId, kind: 'stage_changed', stage: 'ocr', status: 'running', documentId: null });
    await admin.waitFor('ingest.updated');
    await quiet();
    expect(ivan.events.filter((e) => e.event === 'ingest.updated')).toEqual([]);
    expect(gina.events.filter((e) => e.event !== 'ready')).toEqual([]);
    for (const s of [alice, ivan, admin, gina]) s.close();
  });

  it('document and folder hints need READ_META on the resource ACL; a notice naming another tenant is dropped', async () => {
    const [alice, ivan, gina] = await Promise.all([openStream('alice'), openStream('ivan'), openStream('gina', globex)]);
    await Promise.all([alice.waitFor('ready'), ivan.waitFor('ready'), gina.waitFor('ready')]);
    const documentId = newId();
    await notify(acme.id, { k: 'document', e: 'document.renamed', d: documentId, a: financeAcl, f: [folders.finance] });
    expect((await alice.waitFor('document.changed')).data).toEqual({ documentId, folderIds: [folders.finance], type: 'document.renamed' });
    await notify(acme.id, { k: 'folder', e: 'folder.created', f: folders.finance, a: financeAcl, p: [acme.rootFolderId] });
    expect((await alice.waitFor('folder.changed')).data).toMatchObject({ folderId: folders.finance });
    await quiet();
    expect(ivan.events.map((e) => e.event)).toEqual(['ready']);
    expect(gina.events.map((e) => e.event)).toEqual(['ready']);
    for (const s of [alice, ivan, gina]) s.close();
  });

  it('the notifier turns outbox events into ids-only notices from the live rows', async () => {
    const n = new RealtimeNotifier();
    const notice = await acme.withTenant((trx) =>
      n.notice(trx, { id: newId(), type: 'folder.renamed', version: 1, tenantId: acme.id, aggregateType: 'folder', aggregateId: folders.finance!, occurredAt: new Date().toISOString(), payload: { folderId: folders.finance, name: 'x', oldName: 'y', rowVersion: 2 } } as never),
    );
    expect(notice).toEqual({ t: acme.id, k: 'folder', e: 'folder.renamed', f: folders.finance, a: financeAcl, p: [acme.rootFolderId] });
    expect(JSON.stringify(notice).length).toBeLessThan(400);
  });
});

describe('OCR language settings (T8.02)', () => {
  it('PATCH /tenant sets and clears the workspace default; non-admins are refused', async () => {
    expect((await as('admin').patch('/api/v1/tenant').send({ ocrLanguage: 'ara+eng' }).expect(200)).body.ocrLanguage).toBe('ara+eng');
    expect((await as('admin').get('/api/v1/tenant').expect(200)).body.ocrLanguage).toBe('ara+eng');
    await as('alice').patch('/api/v1/tenant').send({ ocrLanguage: 'eng' }).expect(403);
    await as('admin').patch('/api/v1/tenant').send({ ocrLanguage: 'klingon!' }).expect(400);
    // The other workspace is untouched.
    expect((await as('gina', globex).get('/api/v1/tenant').expect(200)).body.ocrLanguage ?? null).toBeNull();
  });

  it('PATCH /folders/{id} sets the folder language (If-Match), keeps the name, and resolution picks folder over tenant over default', async () => {
    const f = await as('admin').get(`/api/v1/folders/${folders.finance}`).expect(200);
    const r = await as('admin').patch(`/api/v1/folders/${folders.finance}`).set('If-Match', f.headers.etag as string).send({ ocrLanguage: 'fas' }).expect(200);
    expect(r.body).toMatchObject({ name: 'Finance', ocrLanguage: 'fas' });
    await as('admin').patch(`/api/v1/folders/${folders.finance}`).set('If-Match', r.headers.etag as string).send({}).expect(400);
    const settings = new CoreOcrSettings();
    const job = { options: {}, targetFolderId: folders.finance! };
    const resolve = (j: typeof job | { options: { ocrLanguage?: string }; targetFolderId: string | null }) =>
      acme.withTenant((trx) => resolveOcrLanguage(trx, j as never, settings, 'auto'));
    expect(await resolve(job)).toEqual({ language: 'fas', source: 'folder' });
    expect(await resolve({ options: { ocrLanguage: 'urd' }, targetFolderId: folders.finance! })).toEqual({ language: 'urd', source: 'job' });
    expect(await resolve({ options: {}, targetFolderId: acme.rootFolderId })).toEqual({ language: 'ara+eng', source: 'tenant' });
    // A subfolder inherits the nearest ancestor setting.
    const sub = (await as('admin').post('/api/v1/folders').send({ parentId: folders.finance, name: 'Inbox' }).expect(201)).body.id as string;
    expect(await resolve({ options: {}, targetFolderId: sub })).toEqual({ language: 'fas', source: 'folder' });
    // Clearing falls back to the tenant default.
    const f2 = await as('admin').get(`/api/v1/folders/${folders.finance}`).expect(200);
    await as('admin').patch(`/api/v1/folders/${folders.finance}`).set('If-Match', f2.headers.etag as string).send({ ocrLanguage: null }).expect(200);
    expect(await resolve(job)).toEqual({ language: 'ara+eng', source: 'tenant' });
    // Another workspace's setting is not visible.
    expect(await globex.withTenant((trx) => settings.tenantLanguage(trx))).toBeUndefined();
  });

  it('the folder of another workspace answers 404', async () => {
    await as('gina', globex).patch(`/api/v1/folders/${folders.finance}`).set('If-Match', 'W/"1"').send({ ocrLanguage: 'eng' }).expect(404);
  });
});
