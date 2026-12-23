/**
 * Phase 15 CORE integration (Testcontainers Postgres + test issuer): the due list and the sweep (T15.01), batches, typed approval and
 * the executor with its hold re-check, stub and certificate (T15.02), audit filters, export and verify (T15.03), and the GC (T15.20).
 * The worker is not running: the tests call the executor and the export job directly, like the jobs would.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { AuditLogService, AuditSealService, BlobMaintenanceService, CORE_INGEST_PORT, DispositionService, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { PgBossJobQueue } from '@dms/queue';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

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
    DEV_CLOCK: '1',
    SECRETS_KEY,
  });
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
const days = (n: number) => `+${n}d`;
const setClock = (offset: string | null) => as('admin').post('/api/v1/dev/clock').send(offset ? { offset } : { reset: true }).expect(200);
const mkSchedule = async (code: string, extra: Record<string, unknown> = {}) =>
  (await as('rita').post('/api/v1/retention-schedules').send({ code, name: `Schedule ${code}`, trigger: 'created', period: 'P1D', action: 'destroy', approvalRequired: true, ...extra }).expect(201)).body as { id: string; code: string };
const assign = (sid: string, targetType: string, targetId: string) => as('rita').post(`/api/v1/retention-schedules/${sid}/assignments`).send({ targetType, targetId }).expect(201);
const due = async (qs = '', who = 'rita') => (await as(who).get(`/api/v1/retention/due${qs}`).expect(200)).body;
const mkHold = async (name: string, documents: string[]) => (await as('rita').post('/api/v1/legal-holds').send({ name, scope: { documents } }).expect(201)).body as { id: string };
const release = (id: string) => as('rita').post(`/api/v1/legal-holds/${id}/release`).send({ reason: 'case closed' }).expect(200);
const exec = (batchId: string) => app.get(DispositionService).executeBatch(acme.id, batchId);
const batchOf = async (id: string, who = 'rita') => (await as(who).get(`/api/v1/dispositions/${id}`).expect(200)).body;
const q = <T>(fn: (trx: Parameters<Parameters<typeof acme.withTenant>[0]>[0]) => Promise<T>) => acme.withTenant(fn);

let inv: { id: string };
let auto: { id: string };
const d: Record<string, string> = {};

describe('due list and sweep (T15.01)', () => {
  it('nothing is due before the clock moves; documents get due dates from the schedule', async () => {
    inv = await mkSchedule('INV-1D');
    auto = await mkSchedule('AUTO-1D', { approvalRequired: false });
    for (const n of ['d1', 'd2', 'd3', 'd4', 'd6']) d[n] = await file(`${n}.pdf`, folders.invoices!);
    d.d5 = await file('d5.pdf', folders.misc!);
    await assign(inv.id, 'folder', folders.invoices!);
    await assign(auto.id, 'folder', folders.misc!);
    expect((await due()).totals).toEqual({ due: 0, eligible: 0, held: 0, inBatch: 0 });
    expect((await as('alice').get('/api/v1/retention/due').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
  });

  it('after +2d: held documents are listed as excluded with the hold; a record is due like the others', async () => {
    await as('alice').post(`/api/v1/documents/${d.d3}/declare-record`).send({}).expect(200);
    const hold = await mkHold('Case 2026-17', [d.d2!]);
    await setClock(days(2));
    const r = await due();
    expect(r.totals).toEqual({ due: 6, eligible: 5, held: 1, inBatch: 0 });
    const held = r.items.find((i: { documentId: string }) => i.documentId === d.d2);
    expect(held).toMatchObject({ held: true, holds: [{ id: hold.id, name: 'Case 2026-17' }], excluded: { code: 'LEGAL_HOLD_ACTIVE', holds: [{ name: 'Case 2026-17' }] }, scheduleCode: 'INV-1D' });
    expect(r.items.find((i: { documentId: string }) => i.documentId === d.d3)).toMatchObject({ isRecord: true, status: 'retained', excluded: null });
    expect((await due('?state=held')).items.map((i: { documentId: string }) => i.documentId)).toEqual([d.d2]);
    expect((await due('?state=eligible')).items).toHaveLength(5);
    expect((await due('?limit=2')).nextCursor).toBeTruthy();
    expect((await due(`?scheduleId=${auto.id}`)).items.map((i: { documentId: string }) => i.documentId)).toEqual([d.d5]);
    expect((await due('?q=d6')).items).toHaveLength(1);
    ids.hold1 = hold.id;
  });

  it('the sweep reports and respects dryRun and the cap', async () => {
    const before = await q((trx) => sql<{ n: string }>`select count(*) as n from audit_event where action = 'retention.swept'`.execute(trx));
    const dry = (await as('rita').post('/api/v1/retention/sweep').send({ dryRun: true }).expect(200)).body;
    expect(dry).toMatchObject({ dryRun: true, scanned: 6, eligible: 5, held: 1, alreadyBatched: 0, capped: false, batchId: null });
    expect(dry.excluded[0]).toMatchObject({ documentId: d.d2, reason: { code: 'LEGAL_HOLD_ACTIVE' } });
    const after = await q((trx) => sql<{ n: string }>`select count(*) as n from audit_event where action = 'retention.swept'`.execute(trx));
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
    const real = (await as('rita').post('/api/v1/retention/sweep').send({}).expect(200)).body;
    expect(real).toMatchObject({ dryRun: false, eligible: 5, batchId: null });
    const sweepAudit = await q((trx) => sql<{ n: string }>`select count(*) as n from audit_event where action = 'retention.swept'`.execute(trx));
    expect(Number(sweepAudit.rows[0]!.n)).toBe(Number(before.rows[0]!.n) + 1);
    expect((await as('alice').post('/api/v1/retention/sweep').send({}).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    // The daily job's entry point (system actor, no batch).
    expect(await app.get(DispositionService).sweepTenant(acme.id)).toMatchObject({ scanned: 6, eligible: 5, held: 1 });
  });
});

describe('batches, approval and the executor (T15.01, T15.02)', () => {
  let batch: { id: string; code: string };

  it('creates a pending batch; held and not-due documents are skipped with a reason', async () => {
    const r = (await as('rita').post('/api/v1/dispositions').send({ documentIds: [d.d1, d.d2, d.d3] }).expect(201)).body;
    batch = r;
    expect(r).toMatchObject({ status: 'pending_approval', itemCount: 2, autoApproved: false, source: 'manual', counts: { pending: 2 } });
    expect(r.code).toMatch(/^DB-[0-9A-Z]{6}$/);
    expect(r.skipped).toEqual([expect.objectContaining({ documentId: d.d2, reason: expect.objectContaining({ code: 'LEGAL_HOLD_ACTIVE' }) })]);
    expect((await as('rita').post('/api/v1/dispositions').send({ documentIds: [d.d1] }).expect(422)).body.code).toBe('RECORD_RULE_FAILED');
    expect((await as('rita').post('/api/v1/dispositions').send({ documentIds: [newId()] }).expect(400)).body.code).toBe('VALIDATION_FAILED');
    expect((await as('rita').post('/api/v1/dispositions').send({}).expect(400)).body.code).toBe('VALIDATION_FAILED');
    expect((await due()).totals).toMatchObject({ inBatch: 2, eligible: 3, held: 1 });
    const detail = await batchOf(batch.id);
    expect(detail.items.map((i: { name: string }) => i.name).sort()).toEqual(['d1.pdf', 'd3.pdf']);
    expect(detail.log.map((l: { kind: string }) => l.kind)).toEqual(['created']);
    expect((await as('rita').get('/api/v1/dispositions').expect(200)).body.items[0].id).toBe(batch.id);
    expect((await as('alice').get('/api/v1/dispositions').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
  });

  it('approval needs the typed id or code (422 otherwise) and the permission', async () => {
    expect((await as('rita').post(`/api/v1/dispositions/${batch.id}/approve`).send({ confirm: 'yes' }).expect(422)).body.code).toBe('CONFIRMATION_MISMATCH');
    await as('alice').post(`/api/v1/dispositions/${batch.id}/approve`).send({ confirm: batch.code }).expect(403);
    await as('rita').post(`/api/v1/dispositions/${batch.id}/approve`).set('If-Match', 'W/"99"').send({ confirm: batch.code }).expect(412);
    const ok = await as('rita').post(`/api/v1/dispositions/${batch.id}/approve`).send({ confirm: batch.code.toLowerCase() }).expect(200);
    expect(ok.body).toMatchObject({ status: 'approved', approvedBy: { displayName: 'Rita Records' } });
    expect((await as('rita').post(`/api/v1/dispositions/${batch.id}/approve`).send({ confirm: batch.code }).expect(409)).body.code).toBe('INVALID_TRANSITION');
    expect((await as('rita').post(`/api/v1/dispositions/${batch.id}/reject`).send({ reason: 'late' }).expect(409)).body.code).toBe('INVALID_TRANSITION');
  });

  it('the executor destroys content, keeps a stub and a certificate, deletes no blob, and the document is disposed (records too)', async () => {
    // Give d1 pages and a rendition so the purge has something to remove.
    await q(async (trx) => {
      await trx.insertInto('file_blob').values({ tenant_id: acme.id, sha256: SHA2, volume_id: VOLUME, storage_key: `tenants/${acme.id}/sha256/22/22/${SHA2}`, size_bytes: 10, mime: 'image/webp', scan_status: 'not_scanned' as const }).execute();
      const v = await trx.selectFrom('document_version').select('id').where('document_id', '=', d.d1!).executeTakeFirstOrThrow();
      await trx.insertInto('page').values({ tenant_id: acme.id, version_id: v.id, page_no: 1, width_pt: 595, height_pt: 842, image_blob_sha256: SHA2 }).execute();
      await trx.insertInto('rendition').values({ tenant_id: acme.id, id: newId(), version_id: v.id, kind: 'thumbnail', blob_sha256: SHA2, params_hash: 'x', produced_by: 'test', produced_by_version: '1', content_type: 'image/webp', size_bytes: 10 }).execute();
    });
    expect(await exec(batch.id)).toBe('done');
    const detail = await batchOf(batch.id);
    expect(detail).toMatchObject({ status: 'done', counts: { done: 2, pending: 0 } });
    expect(detail.log.map((l: { kind: string }) => l.kind)).toEqual(['created', 'approved', 'executing', 'item_done', 'item_done', 'done']);
    expect(detail.items.every((i: { certificate: boolean }) => i.certificate)).toBe(true);
    for (const id of [d.d1!, d.d3!]) {
      const doc = (await as('alice').get(`/api/v1/documents/${id}`).expect(200)).body;
      expect(doc.status).toBe('disposed');
      for (const a of Object.values(doc.actions) as { allowed: boolean; reason: { code: string } }[]) expect(a).toMatchObject({ allowed: false, reason: { code: 'DISPOSED' } });
      expect(doc.rights).toEqual(['readMeta']);
      const stub = (await as('alice').get(`/api/v1/documents/${id}/disposition`).expect(200)).body;
      expect(stub).toMatchObject({ scheduleCode: 'INV-1D', batch: { id: batch.id, code: batch.code }, approvedBy: { displayName: 'Rita Records' }, versionCount: 1, templateName: 'Invoice' });
      const pdf = await as('alice').get(stub.certificateUrl).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (b: Buffer) => c.push(b)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
      expect(pdf.headers['content-type']).toContain('application/pdf');
      expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      await as('alice').get(`/api/v1/documents/${id}/content`).expect(410);
      expect((await as('alice').patch(`/api/v1/documents/${id}`).set('If-Match', 'W/"0"').send({ name: 'x.pdf' })).status).toBeGreaterThanOrEqual(409);
      await as('alice').delete(`/api/v1/documents/${id}`).expect(410);
    }
    expect((await as('alice').get(`/api/v1/documents/${d.d4}/disposition`).expect(404)).body.code).toBe('NOT_FOUND');
    expect((await as('vic').get(`/api/v1/documents/${d.d1}/disposition`)).status).toBe(200);
    // The stub shows in its folder; the content rows are gone; the blobs are NOT deleted by the executor.
    const children = (await as('alice').get(`/api/v1/folders/${folders.invoices}/children`).expect(200)).body.items as { id: string; status: string }[];
    expect(children.find((c) => c.id === d.d1)?.status).toBe('disposed');
    const rows = await q(async (trx) => ({
      versions: Number((await sql<{ n: string }>`select count(*) as n from document_version where document_id = ${d.d1}::uuid`.execute(trx)).rows[0]!.n),
      pages: Number((await sql<{ n: string }>`select count(*) as n from page where image_blob_sha256 = ${SHA2}`.execute(trx)).rows[0]!.n),
      renditions: Number((await sql<{ n: string }>`select count(*) as n from rendition where blob_sha256 = ${SHA2}`.execute(trx)).rows[0]!.n),
      blobs: Number((await sql<{ n: string }>`select count(*) as n from file_blob`.execute(trx)).rows[0]!.n),
      current: (await sql<{ c: string | null }>`select current_version_id as c from document where id = ${d.d1}::uuid`.execute(trx)).rows[0]!.c,
    }));
    expect(rows).toEqual({ versions: 0, pages: 0, renditions: 0, blobs: 2, current: null });
    // Audit: document.disposed per item with the approver as actor, plus the batch events.
    const aud = (await as('audrey').get(`/api/v1/audit?actorId=${ids.rita}&action=document.disposed`).expect(200)).body.items;
    expect(aud.map((e: { documentId: string }) => e.documentId).sort()).toEqual([d.d1, d.d3].sort());
    const batchEvents = (await as('audrey').get('/api/v1/audit?action=disposition_batch.').expect(200)).body.items.map((e: { action: string }) => e.action);
    expect(batchEvents).toEqual(expect.arrayContaining(['disposition_batch.created', 'disposition_batch.approved', 'disposition_batch.executing', 'disposition_batch.done']));
    // Re-running a finished batch is a no-op.
    expect(await exec(batch.id)).toBe('ignored');
  });

  it('the purge function refuses anything outside an executing batch, and the version table stays immutable', async () => {
    await expect(q((trx) => sql`select purge_document_content(${d.d4}::uuid)`.execute(trx))).rejects.toThrow(/not part of an executing disposition batch/);
    await expect(q((trx) => sql`delete from document_version where document_id = ${d.d4}::uuid`.execute(trx))).rejects.toThrow(/immutable/);
  });

  it('a hold applied after approval stops the item at execution (re-checked under the row lock); the batch still finishes', async () => {
    const r = (await as('rita').post('/api/v1/dispositions').send({ documentIds: [d.d4, d.d6] }).expect(201)).body;
    await as('rita').post(`/api/v1/dispositions/${r.id}/approve`).send({ confirm: r.id }).expect(200);
    const late = await mkHold('Late hold', [d.d4!]);
    expect(await exec(r.id)).toBe('done');
    const detail = await batchOf(r.id);
    expect(detail.counts).toEqual({ pending: 0, done: 1, skipped: 1, failed: 0 });
    expect(detail.items.find((i: { documentId: string }) => i.documentId === d.d4)).toMatchObject({ status: 'skipped', reason: { code: 'LEGAL_HOLD_ACTIVE', holds: [{ name: 'Late hold' }] } });
    expect((await doc(d.d4!)).status).toBe('active');
    expect((await doc(d.d6!)).status).toBe('disposed');
    ids.late = late.id;
  });

  it('a batch whose schedules need no approval is approved at once and executes', async () => {
    const r = (await as('rita').post('/api/v1/dispositions').send({ all: true, scheduleId: auto.id }).expect(201)).body;
    expect(r).toMatchObject({ status: 'approved', autoApproved: true, itemCount: 1 });
    expect(await exec(r.id)).toBe('done');
    expect((await doc(d.d5!)).status).toBe('disposed');
    expect((await batchOf(r.id)).log.map((l: { kind: string }) => l.kind)).toContain('auto_approved');
  });

  it('reject leaves the documents untouched and puts them back in the due list', async () => {
    await release(ids.late!);
    const r = (await as('rita').post('/api/v1/dispositions').send({ all: true }).expect(201)).body;
    expect(r.itemCount).toBe(1);
    await as('rita').post(`/api/v1/dispositions/${r.id}/reject`).send({}).expect(400);
    const rejected = (await as('rita').post(`/api/v1/dispositions/${r.id}/reject`).send({ reason: 'keep for the audit' }).expect(200)).body;
    expect(rejected).toMatchObject({ status: 'rejected', rejectReason: 'keep for the audit', rejectedBy: { displayName: 'Rita Records' } });
    expect((await as('rita').post(`/api/v1/dispositions/${r.id}/approve`).send({ confirm: r.code }).expect(409)).body.code).toBe('INVALID_TRANSITION');
    expect((await doc(d.d4!)).status).toBe('active');
    expect((await due()).totals).toMatchObject({ eligible: 1, inBatch: 0 });
  });

  it('releasing the hold makes the document eligible again (the hold on d2 is still active until released)', async () => {
    expect((await due()).totals).toMatchObject({ held: 1, eligible: 1 });
    await release(ids.hold1!);
    expect((await due()).totals).toMatchObject({ held: 0, eligible: 2 });
    const proposed = (await as('rita').post('/api/v1/retention/sweep').send({ createBatch: true }).expect(200)).body;
    expect(proposed).toMatchObject({ eligible: 2, batchId: expect.any(String) });
    expect(await batchOf(proposed.batchId)).toMatchObject({ source: 'sweep', status: 'pending_approval', itemCount: 2 });
    await as('rita').post(`/api/v1/dispositions/${proposed.batchId}/reject`).send({ reason: 'proposed by the sweep, not wanted now' }).expect(200);
  });
});

describe('garbage collection honours references and holds (T15.20)', () => {
  it('a blob still used by a live (here held) document survives; freed blobs go after the grace period', async () => {
    // d2 is held again and still references SHA1 (shared with the disposed documents).
    const hold = await mkHold('GC hold', [d.d2!]);
    const gc = app.get(BlobMaintenanceService);
    const run = await gc.runGc(acme.id, { graceHours: 0 });
    expect(run.stats).toMatchObject({ deleted: 1, skippedShared: 1, skippedHeld: 1 });
    const left = await q(async (trx) => (await sql<{ sha256: string }>`select sha256 from file_blob`.execute(trx)).rows.map((r) => r.sha256));
    expect(left).toEqual([SHA1]);
    // Dev route (DEV_CLOCK=1): admin only, grace override.
    const viaRoute = (await as('admin').post('/api/v1/dev/gc').send({ graceHours: 0 }).expect(200)).body;
    expect(viaRoute).toMatchObject({ status: 'ok', deleted: 0, skippedShared: 1, skippedHeld: 1 });
    await as('alice').post('/api/v1/dev/gc').send({}).expect(403);
    // The hold goes, the last document is disposed, the shared blob is finally unreferenced and deleted.
    await release(hold.id);
    const b = (await as('rita').post('/api/v1/dispositions').send({ all: true }).expect(201)).body;
    await as('rita').post(`/api/v1/dispositions/${b.id}/approve`).send({ confirm: b.code }).expect(200);
    expect(await exec(b.id)).toBe('done');
    expect((await gc.runGc(acme.id, { graceHours: 0 })).stats).toMatchObject({ deleted: 1, skippedShared: 0, skippedHeld: 0 });
    expect(await q(async (trx) => Number((await sql<{ n: string }>`select count(*) as n from file_blob`.execute(trx)).rows[0]!.n))).toBe(0);
  });
});

describe('audit explorer (T15.03)', () => {
  it('filters by actor, action prefix, resource and time with a cursor; the explorer indexes serve the filters', async () => {
    const all = (await as('audrey').get('/api/v1/audit?limit=5').expect(200)).body;
    expect(all.items).toHaveLength(5);
    expect(all.nextCursor).toBeTruthy();
    const next = (await as('audrey').get(`/api/v1/audit?limit=5&cursor=${all.nextCursor}`).expect(200)).body;
    expect(next.items[0].id).not.toBe(all.items[0].id);
    const byActor = (await as('audrey').get(`/api/v1/audit?actorId=${ids.rita}&limit=200`).expect(200)).body.items;
    expect(byActor.length).toBeGreaterThan(5);
    expect(byActor.every((e: { actor: { id: string } }) => e.actor.id === ids.rita)).toBe(true);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect((await as('audrey').get(`/api/v1/audit?from=${encodeURIComponent(future)}`).expect(200)).body.items).toEqual([]);
    expect((await as('rita').get('/api/v1/audit').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    // EXPLAIN under forced RLS: with sequential scans off the planner must pick the filter indexes (data is tiny, so only the reachability is checked).
    const plan = async (where: string) =>
      q(async (trx) => {
        await sql`set local enable_seqscan = off`.execute(trx);
        const r = await sql<{ 'QUERY PLAN': unknown }>`${sql.raw(`explain (format json) select id from audit_event e where ${where}`)}`.execute(trx);
        return JSON.stringify(r.rows);
      });
    expect(await plan(`e.action = 'document.disposed'`)).toMatch(/tenant_id_action_occurred_at_id_idx/);
    expect(await plan(`e.actor_id = '${ids.rita}'`)).toMatch(/tenant_id_actor_id_occurred_at_id_idx/);
  });

  it('export: 202 with a job, then the CSV for the same filter; permission audit.export; verify walks the chain', async () => {
    await as('rita').get('/api/v1/audit/export').expect(403);
    const accepted = await as('audrey').get(`/api/v1/audit/export?actorId=${ids.rita}&action=document.disposed`).expect(202);
    expect(accepted.body).toMatchObject({ status: 'queued', downloadUrl: null });
    await as('audrey').get(accepted.body.downloadUrl ?? `${accepted.body.statusUrl}/download`).expect(409);
    await app.get(AuditLogService).runExport(acme.id, accepted.body.id as string);
    const status = (await as('audrey').get(accepted.body.statusUrl).expect(200)).body;
    expect(status).toMatchObject({ status: 'done', truncated: false });
    expect(status.rowCount).toBeGreaterThanOrEqual(4);
    const csv = await as('audrey').get(status.downloadUrl).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (b: Buffer) => c.push(b)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = (csv.body as Buffer).toString('utf8').replace(/^\uFEFF/, '').trim().split('\r\n');
    expect(lines[0]).toBe('id,occurredAt,action,actorType,actorId,actorName,onBehalfOf,resourceType,resourceId,documentId,versionNo,outcome,requestId,ip,userAgent,sealSeq,details');
    expect(lines.length - 1).toBe(status.rowCount);
    expect(lines.slice(1).every((l) => l.includes(',document.disposed,') && l.includes(ids.rita!))).toBe(true);
    await as('rita').get(status.statusUrl).expect(403);
    // Verify: seal first (the worker does it every few seconds), then the chain is OK; tampering is covered by phase2.
    await acme.withTenant((trx) => app.get(AuditSealService).seal(trx));
    const v = (await as('audrey').get('/api/v1/audit/verify').expect(200)).body;
    expect(v).toMatchObject({ ok: true, firstBadSeq: null });
    expect(v.checked).toBe(v.sealed);
    expect(v.checked).toBeGreaterThan(10);
  });
});

describe('isolation', () => {
  it('another tenant sees none of it: 404 on ids, and the lists are empty', async () => {
    const batchId = (await as('rita').get('/api/v1/dispositions').expect(200)).body.items[0].id as string;
    const gina = (path: string) => as('gary', globex).get(path);
    await as('gary', globex).get('/api/v1/retention/due').expect(403);
    const globexRole = (await globex.withTenant((trx) => trx.selectFrom('role').select('id').where('key', '=', 'records-manager').executeTakeFirstOrThrow())).id;
    await as('gina', globex).put(`/api/v1/users/${ids.gary}/roles`).send({ roleIds: [globexRole] }).expect(200);
    expect((await gina('/api/v1/dispositions').expect(200)).body.items).toEqual([]);
    expect((await gina('/api/v1/retention/due').expect(200)).body.totals.due).toBe(0);
    await gina(`/api/v1/dispositions/${batchId}`).expect(404);
    await as('gary', globex).post(`/api/v1/dispositions/${batchId}/approve`).send({ confirm: 'x' }).expect(404);
    await gina(`/api/v1/documents/${d.d1}/disposition`).expect(404);
    await gina(`/api/v1/documents/${d.d1}/disposition-certificate`).expect(404);
  });
});
