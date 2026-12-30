/**
 * Permanent deletion of trashed documents (docs/planning/doc-purge-interfaces.md): single purge, "empty trash" as a bulk
 * operation, the command line, what is destroyed (and then freed by the GC), and the refusals.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { BlobMaintenanceService, CORE_INGEST_PORT, OperationsService, PurgeService, RequestContext, TenantDb, TenantDirectory, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { PgBossJobQueue } from '@dms/queue';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';
import { runPurge, type PurgeArgs, type PurgeDeps } from './cli/devms-purge.js';

// Many requests per test (documents are filed one by one): generous under load.
vi.setConfig({ testTimeout: 240_000 });

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const VOLUME = '00000000-0000-7000-8000-00000000f002';
const fakeIngest: IngestSubmissionPort = { submitCheckin: async () => ({ ingestJobId: newId() }) };

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port: CoreIngestPort;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const groups: Record<string, string> = {};
const folders: Record<string, string> = {};
let invoiceTemplate = '';
let appEnv: ReturnType<typeof loadConfig>;

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    patch: (url: string) => auth(http().patch(url)),
    delete: (url: string) => auth(http().delete(url)),
    put: (url: string) => auth(http().put(url)),
  };
};
const rightsOf = (p: PresetName) => toWireNames(PRESETS[p]);

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance'], 'acme'],
  ['rita', 'Rita Records', 'rita@acme.test', ['/finance'], 'acme'],
  ['vic', 'Vic Viewer', 'vic@acme.test', ['/viewers'], 'acme'],
  ['audrey', 'Audrey Auditor', 'audrey@acme.test', [] as string[], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
  ['gary', 'Gary Globex', 'gary@globex.example', [] as string[], 'globex'],
] as const;

beforeAll(async () => {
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
  const env = (appEnv = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    METRICS_ENABLED: 'false',
    DATABASE_URL: db.url('dms_api'),
    DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'),
    KEYCLOAK_PUBLIC_URL: issuer.baseUrl,
    KEYCLOAK_INTERNAL_URL: issuer.baseUrl,
    KEYCLOAK_ADMIN_URL: issuer.baseUrl,
    DEV_CLOCK: '1',
    SECRETS_KEY,
  }));
  // Install pg-boss (the worker does this at start-up) so queued jobs can be sent.
  const boss = PgBossJobQueue.fromConnection({ connectionString: db.url('dms_worker'), createSchema: false, supervise: false });
  await boss.start();
  await boss.stop({ graceful: false });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: fakeIngest } });
  await app.init();
  port = app.get(CORE_INGEST_PORT);
  for (const [who, name, email, gs, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...gs] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  await acme.withTenant(async (trx) => {
    for (const g of await trx.selectFrom('group').select(['id', 'name']).execute()) groups[g.name] = g.id;
  });
  const roles = await acme.withTenant((trx) => trx.selectFrom('role').select(['id', 'key']).execute());
  const role = (k: string) => roles.find((r) => r.key === k)!.id;
  await as('admin').put(`/api/v1/users/${ids.rita}/roles`).send({ roleIds: [role('records-manager')] }).expect(200);
  await as('admin').put(`/api/v1/users/${ids.audrey}/roles`).send({ roleIds: [role('auditor')] }).expect(200);
  const entry = (principalType: string, principalId: string, p: PresetName = 'owner') => ({ principalType, principalId, rights: rightsOf(p) });
  const standard = () => [entry('group', groups.finance!), entry('role', role('admin')), entry('group', groups.viewers!, 'viewer')];
  folders.finance = await folder('Finance', acme.rootFolderId, standard());
  folders.invoices = await folder('Invoices 2026', folders.finance, standard());
  folders.misc = await folder('Misc', folders.finance, standard());
  folders.other = await folder('Other', acme.rootFolderId, [entry('group', groups.finance!), entry('role', role('admin'))]);
  const tpl = await as('admin')
    .post('/api/v1/templates')
    .send({ name: 'Invoice', fields: [{ label: 'Invoice no', type: 'text', required: true }, { label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } }] })
    .expect(201);
  invoiceTemplate = tpl.body.id as string;
}, 600_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

async function folder(name: string, parentId: string, entries: unknown[]): Promise<string> {
  const id = (await as('admin').post('/api/v1/folders').send({ parentId, name }).expect(201)).body.id as string;
  const etag = (await as('admin').get(`/api/v1/folders/${id}/acl`).expect(200)).headers.etag as string;
  await as('admin').put(`/api/v1/folders/${id}/acl`).set('If-Match', etag).send({ inherit: false, entries }).expect(200);
  return id;
}

/** Registers a document in a folder, optionally with the Invoice template, and files it (status active). */
async function file(name: string, where = folders.invoices!, withTemplate = true, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId: where, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount: 1 },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  if (withTemplate) {
    const t = await as(by).put(`/api/v1/documents/${reg.documentId}/template`).set('If-Match', 'W/"0"').send({ templateId: invoiceTemplate }).expect(200);
    await as(by).put(`/api/v1/documents/${reg.documentId}/metadata`).set('If-Match', t.headers.etag as string).send({ values: { invoice_no: name, amount: 10 } }).expect(200);
  }
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

const doc = async (id: string, who = 'alice') => (await as(who).get(`/api/v1/documents/${id}`).expect(200)).body;
const SHA2 = '2'.repeat(64);
const q = <T>(fn: (trx: Parameters<Parameters<typeof acme.withTenant>[0]>[0]) => Promise<T>) => acme.withTenant(fn);

const SHA3 = '3'.repeat(64);
const count = async (table: string, where: string): Promise<number> =>
  q(async (trx) => Number((await sql<{ n: string }>`${sql.raw(`select count(*)::text as n from ${table} where ${where}`)}`.execute(trx)).rows[0]!.n));
const blob = (sha: string) =>
  q((trx) =>
    trx
      .insertInto('file_blob')
      .values({ tenant_id: acme.id, sha256: sha, volume_id: VOLUME, storage_key: `tenants/${acme.id}/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`, size_bytes: 77, mime: 'application/pdf', scan_status: 'clean' as const })
      .execute(),
  );
const etag = async (id: string) => (await as('alice').get(`/api/v1/documents/${id}`).expect(200)).headers.etag as string;
const trash = async (id: string) => as('alice').delete(`/api/v1/documents/${id}`).set('If-Match', await etag(id)).expect(200);
const purge = (id: string, confirmName: string, who = 'admin') => as(who).post(`/api/v1/documents/${id}/purge`).send({ confirmName });
const emptyTrash = (body: Record<string, unknown>, who = 'admin') => as(who).post('/api/v1/trash/purge').send(body);
const operation = async (id: string) => (await as('admin').get(`/api/v1/operations/${id}`).expect(200)).body;
const run = (operationId: string) => app.get(OperationsService).run(acme.id, operationId);
const hold = async (name: string, documents: string[]) => (await as('rita').post('/api/v1/legal-holds').send({ name, scope: { documents } }).expect(201)).body.id as string;

/** A document with its own blob and everything a purge has to remove, including the capture rows. */
async function full(name: string, sha: string): Promise<{ id: string; jobId: string }> {
  await blob(sha);
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids.alice!,
      target: { kind: 'folder', folderId: folders.invoices!, name },
      original: { blobSha256: sha, mime: 'application/pdf', sizeBytes: 77, originalFilename: `${name}`, pageCount: 1 },
      profile: 'minimal',
    }),
  );
  const id = reg.documentId;
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: id, to: 'processing', stage: 'normalize' }));
  await as('alice').put(`/api/v1/documents/${id}/template`).set('If-Match', 'W/"0"').send({ templateId: invoiceTemplate }).expect(200);
  const meta = await as('alice').get(`/api/v1/documents/${id}/metadata`).expect(200);
  await as('alice').put(`/api/v1/documents/${id}/metadata`).set('If-Match', meta.headers.etag as string).send({ values: { invoice_no: 'secret-42', amount: 10 } }).expect(200);
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: id }));
  await q(async (trx) => {
    const v = await trx.selectFrom('document_version').select('id').where('document_id', '=', id).executeTakeFirstOrThrow();
    await trx.insertInto('page').values({ tenant_id: acme.id, version_id: v.id, page_no: 1, width_pt: 595, height_pt: 842, text_blob_sha256: sha }).execute();
    await trx
      .insertInto('rendition')
      .values({ tenant_id: acme.id, id: newId(), version_id: v.id, page_no: 1, kind: 'ocr_words', blob_sha256: sha, params_hash: 'x', produced_by: 't', produced_by_version: '1', content_type: 'application/json', size_bytes: 1 })
      .execute();
    const upload = newId();
    await sql`insert into upload (tenant_id, id, created_by, filename, size_bytes, content_type, status, kind, staging_volume_id, staging_key, expires_at)
              values (app_current_tenant(), ${upload}::uuid, ${ids.alice}::uuid, ${name}, 77, 'application/pdf', 'consumed', 'single', ${VOLUME}::uuid, ${`tenants/${acme.id}/uploads/${upload}`}, now() + interval '1 day')`.execute(trx);
    await sql`insert into ingest_job (tenant_id, id, source, profile, status, created_by, target_folder_id, document_id, version_id, result, comment)
              values (app_current_tenant(), ${jobId}::uuid, 'upload', 'minimal', 'completed', ${ids.alice}::uuid, ${folders.invoices}::uuid, ${id}::uuid, ${v.id}::uuid, '{"text":"secret-42"}'::jsonb, 'secret-42')`.execute(trx);
    await sql`insert into ingest_item (tenant_id, id, job_id, upload_id, filename, sha256) values (app_current_tenant(), ${newId()}::uuid, ${jobId}::uuid, ${upload}::uuid, ${name}, ${sha})`.execute(trx);
  });
  return { id, jobId };
}

describe('POST /documents/{id}/purge', () => {
  it('needs documents.purge, the trash and the exact name', async () => {
    const id = await file('plain.pdf');
    expect((await purge(id, 'plain.pdf').expect(409)).body.code).toBe('INVALID_TRANSITION');
    await trash(id);
    expect((await purge(id, 'plain.pdf', 'alice').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    expect((await purge(id, 'Plain.pdf').expect(422)).body.code).toBe('CONFIRMATION_MISMATCH');
    await purge(newId(), 'plain.pdf').expect(404);
    expect(await count('document_version', `document_id = '${id}'`)).toBe(1);
    await purge(id, 'plain.pdf').expect(204);
    await purge(id, 'plain.pdf').expect(404);
  });

  it('erases content, text, metadata, search entry and capture rows; the GC then frees the blob', async () => {
    await file('keeper.pdf'); // keeps the blob of the other test documents referenced
    const { id, jobId } = await full('contract.pdf', SHA2);
    await trash(id);
    await purge(id, 'contract.pdf').expect(204);
    for (const url of ['', '/versions', '/metadata', '/activity']) await as('admin').get(`/api/v1/documents/${id}${url}`).expect(404);
    await as('alice').post(`/api/v1/documents/${id}/restore`).expect(404);
    expect((await as('alice').get('/api/v1/documents?trashedBy=me').expect(200)).body.items.map((i: { id: string }) => i.id)).not.toContain(id);
    for (const [table, where] of [
      ['document_version', `document_id = '${id}'`],
      ['field_value', `document_id = '${id}'`],
      ['search_document', `id = '${id}'`],
      ['page', `text_blob_sha256 = '${SHA2}'`],
      ['rendition', `blob_sha256 = '${SHA2}'`],
      ['ingest_item', `sha256 = '${SHA2}' or filename = 'contract.pdf'`],
      ['upload', `filename = 'contract.pdf'`],
      ['ingest_job', `id = '${jobId}' and (result is not null or comment is not null)`],
    ] as const) {
      expect(await count(table, where), `${table} where ${where}`).toBe(0);
    }
    expect(await count('document', `id = '${id}' and name = 'purged' and deleted_at is not null and purged_by = '${ids.admin}' and template_id is null`)).toBe(1);
    const audit = await q((trx) => sql<{ details: Record<string, unknown> }>`select details from audit_event where action = 'document.purged' and document_id = ${id}::uuid`.execute(trx));
    expect(audit.rows[0]!.details).toEqual({ name: 'contract.pdf', folderId: folders.invoices, versionCount: 1, bytes: 77 });
    const gc = await app.get(BlobMaintenanceService).runGc(acme.id, { graceHours: 0 });
    expect(gc.status).toBe('ok');
    expect(await count('file_blob', `sha256 = '${SHA2}'`)).toBe(0);
    expect(await count('file_blob', `sha256 = '${SHA1}'`)).toBe(1);
  });

  it('refuses held documents and records, even when already in the trash', async () => {
    const held = await file('held.pdf');
    await trash(held);
    const h = await hold('Purge case', [held]);
    const r = await purge(held, 'held.pdf').expect(409);
    expect(r.body.code).toBe('LEGAL_HOLD_ACTIVE');
    await as('rita').post(`/api/v1/legal-holds/${h}/release`).send({ reason: 'case closed' }).expect(200);
    // A record cannot be trashed through the API; force the state to prove the purge checks it itself.
    await q((trx) => sql`update document set is_record = true where id = ${held}::uuid`.execute(trx));
    expect((await purge(held, 'held.pdf').expect(409)).body.code).toBe('RECORD_FROZEN');
    await expect(q((trx) => sql`select purge_document_content(${held}::uuid)`.execute(trx))).rejects.toThrow(/neither in the trash/);
    await q((trx) => sql`update document set is_record = false where id = ${held}::uuid`.execute(trx));
    await purge(held, 'held.pdf').expect(204);
  });

  it('the database function refuses a document that is not in the trash', async () => {
    const id = await file('live.pdf');
    await expect(q((trx) => sql`select purge_document_content(${id}::uuid)`.execute(trx))).rejects.toThrow(/neither in the trash/);
  });
});

describe('POST /trash/purge (empty trash)', () => {
  it('needs the permission and the typed words', async () => {
    expect((await emptyTrash({ confirm: 'EMPTY TRASH' }, 'alice').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    expect((await emptyTrash({ confirm: 'empty trash' }).expect(422)).body.code).toBe('CONFIRMATION_MISMATCH');
    await emptyTrash({ confirm: 'EMPTY TRASH', olderThanDays: -1 }).expect(400);
    await as('admin').post('/api/v1/operations').send({ type: 'purge', documentIds: [newId()] }).expect(400);
  });

  it('purges the whole trash, keeps held documents, reports per item; olderThanDays filters', async () => {
    const a = await file('a.pdf');
    const b = await file('b.pdf');
    const c = await file('c.pdf');
    for (const id of [a, b, c]) await trash(id);
    await hold('Keep b', [b]);
    await q((trx) => sql`update document set trashed_at = now() - interval '40 days' where id = ${a}::uuid`.execute(trx));

    const old = (await emptyTrash({ confirm: 'EMPTY TRASH', olderThanDays: 30 }).expect(202)).body;
    await run(old.id);
    expect(await operation(old.id)).toMatchObject({ type: 'purge', status: 'done', counts: { total: 1, done: 1, failed: 0 } });

    const all = (await emptyTrash({ confirm: 'EMPTY TRASH' }).expect(202)).body;
    await run(all.id);
    const r = await operation(all.id);
    expect(r).toMatchObject({ status: 'partial', counts: { total: 2, done: 1, failed: 1 } });
    expect(r.items.find((i: { documentId: string }) => i.documentId === b)).toMatchObject({ status: 'failed', errorCode: 'LEGAL_HOLD_ACTIVE' });
    await as('admin').get(`/api/v1/documents/${c}`).expect(404);
    expect(await count('document', `id = '${b}' and status = 'trashed' and deleted_at is null`)).toBe(1);
  });
});

describe('devms-purge (command line)', () => {
  const deps = (): PurgeDeps => ({
    tenant: (slug) => app.get(TenantDirectory).bySlug(slug),
    inTenant: async (slug, fn) => app.get(RequestContext).runForTenant((await app.get(TenantDirectory).bySlug(slug))!, fn),
    purge: (id, name) => app.get(PurgeService).purgeFromCli(id, name),
    trashedIds: (n) => app.get(TenantDb).tx((trx) => app.get(PurgeService).trashedIds(trx, n)),
    gc: (tenantId) => app.get(BlobMaintenanceService).runGc(tenantId, { graceHours: 0 }),
  });
  const args = (a: Partial<PurgeArgs>): PurgeArgs => ({ tenant: 'acme', emptyTrash: false, olderThanDays: 0, gcNow: false, ...a });

  it('purges one document as system:devms-cli and frees the blob with --gc-now', async () => {
    const { id } = await full('cli.pdf', SHA3);
    expect((await runPurge(deps(), args({ document: id }))).exitCode).toBe(1);
    await trash(id);
    expect((await runPurge(deps(), args({ document: id, confirmName: 'wrong' }))).lines[0]).toContain('CONFIRMATION_MISMATCH');
    const r = await runPurge(deps(), args({ document: id, confirmName: 'cli.pdf', gcNow: true }));
    expect(r.exitCode).toBe(0);
    expect(r.lines.join('\n')).toContain('1 document(s) permanently deleted, 0 kept, 77 bytes');
    expect(await count('file_blob', `sha256 = '${SHA3}'`)).toBe(0);
    const audit = await q((trx) => sql<{ actor_type: string; details: { actor: string } }>`select actor_type, details from audit_event where action = 'document.purged' and document_id = ${id}::uuid`.execute(trx));
    expect(audit.rows[0]).toMatchObject({ actor_type: 'system', details: { actor: 'system:devms-cli' } });
  });

  it('empties the trash, keeping what is held; an unknown tenant fails', async () => {
    const id = await file('e.pdf');
    await trash(id);
    const r = await runPurge(deps(), args({ emptyTrash: true }));
    expect(r.exitCode).toBe(0);
    expect(r.lines.at(-2)).toContain('1 document(s) permanently deleted, 1 kept');
    expect((await runPurge(deps(), args({ tenant: 'nope', emptyTrash: true }))).exitCode).toBe(1);
  });
});

describe('isolation', () => {
  it("another tenant's admin gets 404 and empties only its own trash", async () => {
    const id = await file('mine.pdf');
    await trash(id);
    await as('gina', globex).post(`/api/v1/documents/${id}/purge`).send({ confirmName: 'mine.pdf' }).expect(404);
    const op = (await as('gina', globex).post('/api/v1/trash/purge').send({ confirm: 'EMPTY TRASH' }).expect(202)).body;
    await app.get(OperationsService).run(globex.id, op.id);
    expect((await as('gina', globex).get(`/api/v1/operations/${op.id}`).expect(200)).body).toMatchObject({ status: 'done', counts: { total: 0 } });
    await as('admin').get(`/api/v1/operations/${op.id}`).expect(404);
    expect(await count('document', `id = '${id}' and deleted_at is null`)).toBe(1);
  });
});
