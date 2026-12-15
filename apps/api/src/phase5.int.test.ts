/**
 * Phase 5 CORE integration (Testcontainers Postgres + test issuer + fake Keycloak admin API):
 * search with the ACL in SQL (results, counts, facets, suggestions), query language, scope, paging (T5.04), saved
 * searches run with the caller's rights (T5.05), leak tests across ACLs and tenants (T5.06), invitations (T5.07),
 * admin folder tree and take-ownership (T5.08), and a ~300-document latency check.
 *
 * Indexing here replays the tenant's outbox through SearchIndexer (what the `search` consumer does); the relay and
 * consumer path itself is covered by apps/worker `outbox.int.test.ts`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId, type EventEnvelope } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, SearchIndexer, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { PgBossJobQueue } from '@dms/queue';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const VOLUME = '00000000-0000-7000-8000-00000000f002';
const fakeIngest: IngestSubmissionPort = { submitCheckin: async () => ({ ingestJobId: newId() }) };
const PERF_DOCS = 280;

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port: CoreIngestPort;
let indexer: SearchIndexer;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const docs: Record<string, string> = {};
const folders: Record<string, string> = {};
const groups: Record<string, string> = {};
let invoiceTemplate: string;
let lastSeq = 0n;

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    put: (url: string) => auth(http().put(url)),
    patch: (url: string) => auth(http().patch(url)),
    delete: (url: string) => auth(http().delete(url)),
  };
};
const rightsOf = (p: PresetName) => toWireNames(PRESETS[p]);

// ---- fake Keycloak admin API (T5.07) ----

interface KcState {
  users: { id: string; email: string; username: string; groups: string[]; requiredActions: string[] }[];
  groups: { id: string; name: string }[];
  emails: { userId: string; actions: string[]; lifespan: string | null }[];
}
const kc: KcState = { users: [], groups: [], emails: [] };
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
    const body = raw && req.headers['content-type']?.includes('json') ? (JSON.parse(raw) as unknown) : undefined;
    if (url.pathname === '/realms/master/protocol/openid-connect/token') return send(200, { access_token: 'kc-admin', expires_in: 300 });
    const m = /^\/admin\/realms\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return send(404, { error: 'not found' });
    const path = m[2] ?? '';
    if (req.method === 'GET' && path === '/users') {
      const email = url.searchParams.get('email');
      const username = url.searchParams.get('username');
      return send(200, kc.users.filter((u) => (email ? u.email.toLowerCase() === email.toLowerCase() : u.username === username)).map((u) => ({ id: u.id, email: u.email })));
    }
    if (req.method === 'POST' && path === '/users') {
      const b = body as { email: string; username: string; requiredActions?: string[] };
      if (kc.users.some((u) => u.email.toLowerCase() === b.email.toLowerCase())) return send(409, { errorMessage: 'User exists with same email' });
      const id = newId();
      kc.users.push({ id, email: b.email, username: b.username, groups: [], requiredActions: b.requiredActions ?? [] });
      return send(201, undefined, { location: `http://kc/admin/realms/${m[1]}/users/${id}` });
    }
    if (req.method === 'GET' && path === '/groups') {
      const q = url.searchParams.get('search');
      return send(200, kc.groups.filter((g) => g.name === q));
    }
    if (req.method === 'POST' && path === '/groups') {
      kc.groups.push({ id: newId(), name: (body as { name: string }).name });
      return send(201);
    }
    let g = /^\/users\/([^/]+)\/groups\/([^/]+)$/.exec(path);
    if (req.method === 'PUT' && g) {
      kc.users.find((u) => u.id === g![1])?.groups.push(kc.groups.find((x) => x.id === g![2])!.name);
      return send(204);
    }
    g = /^\/users\/([^/]+)\/execute-actions-email$/.exec(path);
    if (req.method === 'PUT' && g) {
      kc.emails.push({ userId: g[1]!, actions: body as string[], lifespan: url.searchParams.get('lifespan') });
      return send(204);
    }
    g = /^\/users\/([^/]+)$/.exec(path);
    if (req.method === 'DELETE' && g) {
      kc.users = kc.users.filter((u) => u.id !== g![1]);
      return send(204);
    }
    return send(404, { error: `unhandled ${req.method} ${path}` });
  });
}

// ---- setup ----

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance', '/hr'], 'acme'],
  ['bob', 'Bob Brown', 'bob@acme.test', ['/hr'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

beforeAll(async () => {
  kcServer = createServer(kcHandler);
  await new Promise<void>((r) => kcServer.listen(0, '127.0.0.1', r));
  const kcUrl = `http://127.0.0.1:${(kcServer.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY, adminEmail: 'admin@acme.test' });
  globex = await createTestTenant({
    platformUrl: db.url('dms_platform'),
    apiUrl: db.url('dms_api'),
    slug: 'globex',
    issuer: issuer.issuerFor('t-globex'),
    secretsKey: SECRETS_KEY,
    adminEmail: 'gina@globex.example',
    externalIdp: { alias: 'globex-sso', displayName: 'Globex SSO' },
  });
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values({
        tenant_id: acme.id,
        sha256: SHA1,
        volume_id: VOLUME,
        storage_key: `tenants/${acme.id}/sha256/${SHA1.slice(0, 2)}/${SHA1.slice(2, 4)}/${SHA1}`,
        size_bytes: 1234,
        mime: 'application/pdf',
        scan_status: 'clean' as const,
      })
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
    SECRETS_KEY,
  });
  // Install pg-boss (the worker does this at start-up) so POST /admin/search/reindex can queue its job.
  const boss = PgBossJobQueue.fromConnection({ connectionString: db.url('dms_worker'), createSchema: false, supervise: false });
  await boss.start();
  await boss.stop({ graceful: false });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: fakeIngest } });
  await app.init();
  port = app.get(CORE_INGEST_PORT);
  indexer = app.get(SearchIndexer);
  for (const [who, name, email, gs, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...gs] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  await acme.withTenant(async (trx) => {
    for (const g of await trx.selectFrom('group').select(['id', 'name']).execute()) groups[g.name] = g.id;
  });
  const adminRole = await acme.withTenant(async (trx) => (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id);
  folders.finance = await folder('Finance', acme.rootFolderId, [
    { principalType: 'group', principalId: groups.finance!, rights: rightsOf('owner') },
    { principalType: 'role', principalId: adminRole, rights: rightsOf('owner') },
  ]);
  folders.hr = await folder('HR', acme.rootFolderId, [
    { principalType: 'group', principalId: groups.hr!, rights: rightsOf('owner') },
    { principalType: 'role', principalId: adminRole, rights: rightsOf('owner') },
  ]);
  // HR / Private: only bob; the Administrator role is NOT in its ACL (T5.08 take-ownership scenario).
  folders.private = await folder('Private', folders.hr, [{ principalType: 'user', principalId: ids.bob!, rights: rightsOf('owner') }]);

  invoiceTemplate = (
    await as('admin')
      .post('/api/v1/templates')
      .send({ name: 'Invoice', fields: [{ label: 'Vendor', type: 'text' }, { label: 'Amount', type: 'money', validation: { currency: 'EUR' } }, { label: 'Paid', type: 'boolean' }] })
      .expect(201)
  ).body.id;

  docs.inv = await ingest(folders.finance, 'ACME INV-4471');
  await invoice(docs.inv, { vendor: 'Acme SA', amount: 1240.5, paid: true }, ['paid', 'q4']);
  docs.globex = await ingest(folders.finance, 'Globex invoice 77');
  await invoice(docs.globex, { vendor: 'Globex', amount: 7800, paid: false }, ['unpaid']);
  docs.contract = await ingest(folders.finance, 'Acme contract');
  docs.salary = await ingest(folders.hr, 'Salary grid 2026', 'bob');
  docs.secret = await ingest(folders.private, 'Zorgon secret plan', 'bob');
  await as('bob').put(`/api/v1/documents/${docs.secret}/tags`).send({ tags: ['hr-secret'] }).expect(200);
  // Phase 2 style share: the contract's own ACL also gives bob Viewer.
  const acl = await as('alice').get(`/api/v1/documents/${docs.contract}/acl`).expect(200);
  await as('alice')
    .put(`/api/v1/documents/${docs.contract}/acl`)
    .set('If-Match', acl.headers.etag as string)
    .send({
      inherit: false,
      entries: [
        ...acl.body.entries.map((e: { principal: { type: string; id: string | null }; rights: string[] }) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
        { principalType: 'user', principalId: ids.bob, rights: rightsOf('viewer') },
      ],
    })
    .expect(200);
  for (let i = 0; i < PERF_DOCS; i += 1) docs[`perf${i}`] = await ingest(folders.finance, `Report ${String(i).padStart(3, '0')} ${['alpha', 'beta', 'gamma', 'delta'][i % 4]}`);
  await indexOutbox();
}, 600_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
  await new Promise((r) => kcServer?.close(r));
});

async function folder(name: string, parentId: string, entries: unknown[]): Promise<string> {
  const id = (await as('admin').post('/api/v1/folders').send({ parentId, name }).expect(201)).body.id as string;
  const etag = (await as('admin').get(`/api/v1/folders/${id}/acl`).expect(200)).headers.etag as string;
  await as('admin').put(`/api/v1/folders/${id}/acl`).set('If-Match', etag).send({ inherit: false, entries }).expect(200);
  return id;
}

async function ingest(folderId: string, name: string, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount: 1 },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

async function invoice(documentId: string, values: Record<string, unknown>, tags: string[]): Promise<void> {
  await as('alice').put(`/api/v1/documents/${documentId}/template`).set('If-Match', 'W/"0"').send({ templateId: invoiceTemplate }).expect(200);
  await as('alice').put(`/api/v1/documents/${documentId}/metadata`).set('If-Match', 'W/"1"').send({ values }).expect(200);
  await as('alice').put(`/api/v1/documents/${documentId}/tags`).send({ tags }).expect(200);
}

/** What the `search` consumer does, for every outbox event not replayed yet (tenant acme). */
async function indexOutbox(): Promise<number> {
  return acme.withTenant(async (trx) => {
    const rows = await trx.selectFrom('outbox_event').select(['seq', 'envelope']).where('seq', '>', String(lastSeq) as never).orderBy('seq').execute();
    for (const r of rows) {
      await indexer.handle(trx, r.envelope as unknown as EventEnvelope);
      lastSeq = BigInt(r.seq as unknown as string);
    }
    return rows.length;
  });
}

const search = (who: string, q: string, extra = '') => as(who).get(`/api/v1/search?q=${encodeURIComponent(q)}${extra}`).expect(200);
const names = (r: request.Response) => (r.body.items as { document: { name: string } }[]).map((i) => i.document.name).sort();

// ---- search (T5.04) ----

describe('search (T5.04)', () => {
  it('full text over names: alice sees what she can read, with facets', async () => {
    const r = await search('alice', 'acme');
    expect(names(r)).toEqual(['ACME INV-4471', 'Acme contract']);
    expect(r.body.totalEstimate).toBe(2);
    expect(r.body.totalExact).toBe(true);
    expect(r.body.query.ast).toEqual({ type: 'term', field: null, value: 'acme' });
    expect(r.body.facets.template).toEqual([{ value: invoiceTemplate, label: 'Invoice', count: 1 }]);
    const hit = r.body.items.find((i: { document: { name: string } }) => i.document.name === 'ACME INV-4471');
    expect(hit.document).toMatchObject({ folderPath: '/Acme Corp/Finance', template: { key: 'invoice', name: 'Invoice' }, tags: ['paid', 'q4'], createdBy: { id: ids.alice } });
    expect(hit.document.fields).toEqual(
      expect.arrayContaining([
        { key: 'vendor', label: 'Vendor', type: 'text', value: 'Acme SA' },
        { key: 'amount', label: 'Amount', type: 'money', value: 1240.5 },
      ]),
    );
    expect(hit.document.rights).toContain('readContent');
    expect(hit.highlights).toEqual([{ field: 'name', page: null, snippet: '<mark>ACME</mark> INV-4471' }]);
  });

  it('demo step 2: vendor:"Acme SA" amount:[1000 TO 5000] (POST); field facets for one template', async () => {
    const r = await as('alice').post('/api/v1/search').send({ q: 'vendor:"Acme SA" amount:[1000 TO 5000]' }).expect(200);
    expect(names(r)).toEqual(['ACME INV-4471']);
    const all = await as('alice').post('/api/v1/search').send({ filters: { template: [invoiceTemplate] } }).expect(200);
    expect(names(all)).toEqual(['ACME INV-4471', 'Globex invoice 77']);
    const vendor = all.body.facets.fields.find((f: { key: string }) => f.key === 'vendor');
    expect(vendor.values.map((v: { value: string }) => v.value).sort()).toEqual(['Acme SA', 'Globex']);
    const paid = await as('alice').post('/api/v1/search').send({ filters: { fields: { paid: ['true'] } } }).expect(200);
    expect(names(paid)).toEqual(['ACME INV-4471']);
  });

  it('demo step 3: acmee~ finds Acme', async () => {
    const r = await search('alice', 'acmee~');
    expect(names(r)).toEqual(expect.arrayContaining(['ACME INV-4471', 'Acme contract']));
    expect(names(r)).not.toContain('Zorgon secret plan');
  });

  it('tags, NOT, OR, template and status fields', async () => {
    expect(names(await search('alice', 'tag:paid'))).toEqual(['ACME INV-4471']);
    expect(names(await search('alice', 'acme -tag:paid'))).toEqual(['Acme contract']);
    expect(names(await search('alice', 'tag:paid OR tag:unpaid'))).toEqual(['ACME INV-4471', 'Globex invoice 77']);
    expect((await search('alice', 'type:invoice')).body.totalEstimate).toBe(2);
    expect((await search('alice', 'status:active', '&limit=1')).body.totalEstimate).toBeGreaterThan(PERF_DOCS);
  });

  it('folder scope covers the subtree; an unreadable scope is 404', async () => {
    expect(names(await search('alice', '', `&folderId=${folders.hr}`))).toEqual(['Salary grid 2026']);
    expect(names(await search('bob', '', `&folderId=${folders.hr}`))).toEqual(['Salary grid 2026', 'Zorgon secret plan']);
    await as('alice').get(`/api/v1/search?folderId=${folders.private}`).expect(404);
  });

  it('400 SEARCH_QUERY_INVALID for a bad query or an unknown field', async () => {
    const r = await as('alice').get(`/api/v1/search?q=${encodeURIComponent('"open')}`).expect(400);
    expect(r.body.code).toBe('SEARCH_QUERY_INVALID');
    expect((await as('alice').get('/api/v1/search?q=nope:x').expect(400)).body.detail).toMatch(/Unknown field/);
    expect((await as('alice').get(`/api/v1/search?q=${encodeURIComponent('vendor:[a TO b]')}`).expect(400)).body.code).toBe('SEARCH_QUERY_INVALID');
  });

  it('cursor paging; a cursor from another query is refused', async () => {
    const p1 = await search('alice', 'report', '&limit=10&sort=name&facets=false');
    expect(p1.body.items).toHaveLength(10);
    expect(p1.body.facets).toBeNull();
    const p2 = await search('alice', 'report', `&limit=10&sort=name&facets=false&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items[0].document.name).toBe('Report 010 gamma');
    await as('alice').get(`/api/v1/search?q=alpha&limit=10&cursor=${p1.body.nextCursor}`).expect(400);
  });

  it('suggest: fields, tags and readable documents only', async () => {
    const r = await as('alice').get('/api/v1/search/suggest?q=ven').expect(200);
    expect(r.body.items).toContainEqual({ kind: 'field', label: 'Vendor (vendor:)', insert: 'vendor:' });
    const v = await as('alice').get(`/api/v1/search/suggest?q=${encodeURIComponent('vendor:ac')}`).expect(200);
    expect(v.body.items).toEqual([{ kind: 'value', label: 'Acme SA', insert: 'vendor:"Acme SA"' }]);
    const d = await as('alice').get('/api/v1/search/suggest?q=acme').expect(200);
    expect(d.body.items.filter((x: { kind: string }) => x.kind === 'document').map((x: { label: string }) => x.label).sort()).toEqual(['ACME INV-4471', 'Acme contract']);
    expect((await as('alice').get('/api/v1/search/suggest?q=zorg').expect(200)).body.items).toEqual([]);
  });

  it('every search request is audited once (search.executed)', async () => {
    const before = await acme.withTenant(async (trx) => Number((await trx.selectFrom('audit_event').select(sql<string>`count(*)`.as('n')).where('action', '=', 'search.executed').executeTakeFirstOrThrow()).n));
    await search('ivan', 'acme');
    const after = await acme.withTenant(async (trx) => Number((await trx.selectFrom('audit_event').select(sql<string>`count(*)`.as('n')).where('action', '=', 'search.executed').executeTakeFirstOrThrow()).n));
    expect(after).toBe(before + 1);
  });

  it('a rename is re-projected by its event', async () => {
    const d = await as('alice').get(`/api/v1/documents/${docs.globex}`).expect(200);
    await as('alice').patch(`/api/v1/documents/${docs.globex}`).set('If-Match', d.headers.etag as string).send({ name: 'Globex invoice 77 (final)' }).expect(200);
    expect(await indexOutbox()).toBeGreaterThan(0);
    expect(names(await search('alice', 'final'))).toEqual(['Globex invoice 77 (final)']);
  });

  it('reindex: 202 for admin.pipeline, 403 otherwise', async () => {
    expect((await as('admin').post('/api/v1/admin/search/reindex').expect(202)).body).toEqual({ queued: true });
    expect((await as('alice').post('/api/v1/admin/search/reindex').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    const r = await indexer.reindexAll((fn) => acme.withTenant(fn));
    expect(r.indexed).toBe(PERF_DOCS + 5);
  });
});

// ---- leaks (T5.06) ----

describe('no leaks: results, counts, facets, suggestions (T5.06)', () => {
  it('bob sees the shared contract but not the Finance invoices, in hits, totals and facets', async () => {
    const r = await search('bob', 'acme');
    expect(names(r)).toEqual(['Acme contract']);
    expect(r.body.totalEstimate).toBe(1);
    expect(r.body.facets.template).toEqual([]);
    expect(r.body.facets.tag).toEqual([]);
    const all = await search('bob', '');
    expect(all.body.totalEstimate).toBe(3);
    expect(all.body.facets.tag.map((t: { value: string }) => t.value)).toEqual(['hr-secret']);
    expect((await as('bob').post('/api/v1/search').send({ q: 'vendor:"Acme SA"' }).expect(200)).body.totalEstimate).toBe(0);
    expect((await as('bob').get(`/api/v1/search/suggest?q=${encodeURIComponent('vendor:a')}`).expect(200)).body.items).toEqual([]);
  });

  it('the HR / Private document is invisible to alice and to the administrator', async () => {
    for (const who of ['alice', 'admin', 'ivan']) {
      const r = await search(who, 'zorgon');
      expect(r.body.totalEstimate).toBe(0);
      expect(r.body.items).toEqual([]);
      expect((await search(who, 'tag:hr-secret')).body.totalEstimate).toBe(0);
      const facets = (await search(who, '')).body.facets;
      expect(facets.tag.map((t: { value: string }) => t.value)).not.toContain('hr-secret');
    }
    expect(names(await search('bob', 'zorgon'))).toEqual(['Zorgon secret plan']);
  });

  it('another tenant sees nothing and gets 404 for saved searches', async () => {
    const r = await as('gina', globex).get('/api/v1/search?q=acme').expect(200);
    expect(r.body.totalEstimate).toBe(0);
    expect(r.body.facets.template).toEqual([]);
  });
});

// ---- saved searches (T5.05) ----

describe('saved searches (T5.05)', () => {
  let id: string;

  it('alice saves a search shared with the hr group', async () => {
    const r = await as('alice')
      .post('/api/v1/saved-searches')
      .send({ name: 'Acme', query: { q: 'acme' }, sharedWith: [{ principalType: 'group', principalId: groups.hr }] })
      .expect(201);
    id = r.body.id;
    expect(r.headers.etag).toBe('W/"0"');
    expect(r.body).toMatchObject({ name: 'Acme', mine: true, owner: { id: ids.alice }, sharedWith: [{ type: 'group', id: groups.hr }] });
    expect((await as('alice').post('/api/v1/saved-searches').send({ name: 'acme', query: {} }).expect(409)).body.code).toBe('NAME_CONFLICT');
    expect((await as('alice').post('/api/v1/saved-searches').send({ name: 'Bad', query: { q: 'nope:x' } }).expect(400)).body.code).toBe('SEARCH_QUERY_INVALID');
  });

  it("bob (sharee) runs it with HIS rights: only the shared contract, not alice's invoices", async () => {
    const list = await as('bob').get('/api/v1/saved-searches?scope=shared').expect(200);
    expect(list.body.items.map((s: { id: string; mine: boolean }) => [s.id, s.mine])).toEqual([[id, false]]);
    expect(names(await as('bob').post(`/api/v1/saved-searches/${id}/run`).send({}).expect(200))).toEqual(['Acme contract']);
    expect(names(await as('alice').post(`/api/v1/saved-searches/${id}/run`).send({}).expect(200))).toEqual(['ACME INV-4471', 'Acme contract']);
  });

  it('sharees cannot change it; others and other tenants get 404', async () => {
    expect((await as('bob').patch(`/api/v1/saved-searches/${id}`).send({ name: 'Mine now' }).expect(403)).body.code).toBe('FORBIDDEN');
    await as('bob').delete(`/api/v1/saved-searches/${id}`).expect(403);
    await as('ivan').get(`/api/v1/saved-searches/${id}`).expect(404);
    await as('ivan').post(`/api/v1/saved-searches/${id}/run`).send({}).expect(404);
    await as('gina', globex).get(`/api/v1/saved-searches/${id}`).expect(404);
    expect((await as('ivan').get('/api/v1/saved-searches').expect(200)).body.items).toEqual([]);
  });

  it('owner updates with If-Match (412 when stale), unshares, deletes', async () => {
    await as('alice').patch(`/api/v1/saved-searches/${id}`).set('If-Match', 'W/"9"').send({ name: 'x' }).expect(412);
    const r = await as('alice').patch(`/api/v1/saved-searches/${id}`).set('If-Match', 'W/"0"').send({ name: 'Acme docs', sharedWith: [] }).expect(200);
    expect(r.body).toMatchObject({ name: 'Acme docs', rowVersion: 1, sharedWith: [] });
    await as('bob').get(`/api/v1/saved-searches/${id}`).expect(404);
    await as('alice').delete(`/api/v1/saved-searches/${id}`).expect(204);
    await as('alice').get(`/api/v1/saved-searches/${id}`).expect(404);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('resource_id', '=', id).orderBy('occurred_at').execute());
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['saved_search.created', 'saved_search.updated', 'saved_search.deleted', 'search.executed']));
  });
});

// ---- admin folders (T5.08) ----

describe('admin folders and take-ownership (T5.08)', () => {
  it('needs admin.acls', async () => {
    expect((await as('alice').get('/api/v1/admin/folders').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    await as('alice').post(`/api/v1/admin/folders/${folders.private}/take-ownership`).send({ reason: 'audit request' }).expect(403);
  });

  it('lists every folder with its permissions, also those the admin cannot read; no documents', async () => {
    const r = await as('admin').get('/api/v1/admin/folders').expect(200);
    expect(r.body.truncated).toBe(false);
    const priv = r.body.items.find((f: { id: string }) => f.id === folders.private);
    expect(priv).toMatchObject({ name: 'Private', path: '/Acme Corp/HR/Private', parentId: folders.hr, inherited: false, adminCanRead: false, depth: 3 });
    expect(priv.entries).toEqual([{ principal: expect.objectContaining({ type: 'user', id: ids.bob }), rights: rightsOf('owner'), preset: 'owner' }]);
    expect(r.body.items.find((f: { id: string }) => f.id === folders.finance).adminCanRead).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('Zorgon');
    await as('admin').get(`/api/v1/folders/${folders.private}`).expect(404);
  });

  it('take-ownership needs a reason, adds Administrator Owner, audits with high severity', async () => {
    await as('admin').post(`/api/v1/admin/folders/${folders.private}/take-ownership`).send({}).expect(400);
    await as('admin').post(`/api/v1/admin/folders/${newId()}/take-ownership`).send({ reason: 'audit request' }).expect(404);
    const r = await as('admin').post(`/api/v1/admin/folders/${folders.private}/take-ownership`).send({ reason: 'Audit request #42' }).expect(200);
    expect(r.body.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ principal: expect.objectContaining({ type: 'role', displayName: expect.stringMatching(/admin/i) }), preset: 'owner' }),
        expect.objectContaining({ principal: expect.objectContaining({ type: 'user', id: ids.bob }), preset: 'owner' }),
      ]),
    );
    expect(r.body.rights).toEqual(rightsOf('owner'));
    await as('admin').get(`/api/v1/folders/${folders.private}`).expect(200);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['details', 'actor_id']).where('action', '=', 'folder.ownership_taken').execute());
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toMatchObject({ severity: 'high', reason: 'Audit request #42', mode: 'in_place' });
    // Search follows (readable ACL ids are live): the admin now finds the private document.
    await indexOutbox();
    expect(names(await search('admin', 'zorgon'))).toEqual(['Zorgon secret plan']);
    expect((await search('alice', 'zorgon')).body.totalEstimate).toBe(0);
  });
});

// ---- invitations (T5.07) ----

describe('invite user (T5.07)', () => {
  let invitedId: string;

  it('needs admin.users', async () => {
    expect((await as('alice').post('/api/v1/users/invitations').send({ email: 'maria@acme.test' }).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
  });

  it('creates the Keycloak user, sends the set-password email, pre-provisions roles and groups', async () => {
    const r = await as('admin')
      .post('/api/v1/users/invitations')
      .send({ email: 'maria@acme.test', displayName: 'Maria Lopez', groupIds: [groups.finance] })
      .expect(201);
    invitedId = r.body.user.id;
    expect(r.body).toMatchObject({ emailSent: true, user: { email: 'maria@acme.test', displayName: 'Maria Lopez', status: 'active', groups: [expect.objectContaining({ id: groups.finance })] } });
    const kcUser = kc.users.find((u) => u.email === 'maria@acme.test')!;
    expect(kcUser).toMatchObject({ username: 'maria@acme.test', requiredActions: ['UPDATE_PASSWORD'], groups: ['finance'] });
    expect(kc.emails).toEqual([{ userId: kcUser.id, actions: ['UPDATE_PASSWORD'], lifespan: String(72 * 3600) }]);
    const row = await acme.withTenant((trx) => trx.selectFrom('user').select(['oidc_subject', 'invited_by']).where('id', '=', invitedId).executeTakeFirstOrThrow());
    expect(row).toEqual({ oidc_subject: kcUser.id, invited_by: ids.admin });
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('details').where('action', '=', 'user.invited').execute());
    expect(audit[0]!.details).toMatchObject({ email: 'maria@acme.test', emailSent: true });
  });

  it('first login attaches to the invited user; maria (finance) finds the invoices', async () => {
    const kcUser = kc.users.find((u) => u.email === 'maria@acme.test')!;
    tokens.maria = await issuer.accessToken('t-acme', { subject: kcUser.id, name: 'Maria Lopez', email: 'maria@acme.test', groups: ['/finance'] });
    const me = await as('maria').get('/api/v1/me').expect(200);
    expect(me.body.user.id).toBe(invitedId);
    expect(names(await search('maria', 'acme'))).toEqual(['ACME INV-4471', 'Acme contract']);
  });

  it('409 EMAIL_TAKEN for an existing app or realm user; nothing is left behind', async () => {
    expect((await as('admin').post('/api/v1/users/invitations').send({ email: 'Alice@acme.test' }).expect(409)).body.code).toBe('EMAIL_TAKEN');
    kc.users.push({ id: newId(), email: 'kc-only@acme.test', username: 'kc-only@acme.test', groups: [], requiredActions: [] });
    expect((await as('admin').post('/api/v1/users/invitations').send({ email: 'kc-only@acme.test' }).expect(409)).body.code).toBe('EMAIL_TAKEN');
    expect(await acme.withTenant((trx) => trx.selectFrom('user').select('id').where('email', '=', 'kc-only@acme.test').execute())).toEqual([]);
    await as('admin').post('/api/v1/users/invitations').send({ email: 'x@acme.test', roleIds: [newId()] }).expect(400);
  });

  it('422 EXTERNAL_IDP_MANAGED for a workspace that signs in through an external IdP', async () => {
    const before = kc.users.length;
    const r = await as('gina', globex).post('/api/v1/users/invitations').send({ email: 'new@globex.example' }).expect(422);
    expect(r.body.code).toBe('EXTERNAL_IDP_MANAGED');
    expect(r.body.detail).toMatch(/Globex SSO/);
    expect(kc.users.length).toBe(before);
  });
});

// ---- latency (T5.04) ----

describe(`latency on ~${PERF_DOCS + 5} documents`, () => {
  it('p95 of GET /search (text + facets) is under 300 ms', async () => {
    const queries = ['report', 'alpha', 'acme', '', 'report -beta', 'repor~', 'tag:paid', 'report gamma'];
    const times: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const started = performance.now();
      await search('alice', queries[i % queries.length]!);
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95) - 1]!;
    console.log(`search p50 ${times[Math.floor(times.length / 2)]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
    expect(p95).toBeLessThan(300);
  });
});
