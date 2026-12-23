/**
 * Phase 14 CORE integration (Testcontainers Postgres + test issuer): retention schedules and resolution (T14.01), the retention
 * clock (T14.02), declared records and their freeze (T14.03), legal holds and every guarded path (T14.04), isolation and audit.
 * The pure resolution and period maths are covered by packages/domain/src/retention.test.ts.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId, type EventEnvelope } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, HoldsService, RecordsService, SearchIndexer, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { createLogger } from '@dms/observability';
import { PgBossJobQueue } from '@dms/queue';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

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
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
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
const etagOf = async (id: string, who = 'alice') => (await as(who).get(`/api/v1/documents/${id}`).expect(200)).headers.etag as string;
const records = async (id: string, who = 'rita') => (await as(who).get(`/api/v1/documents/${id}/records`).expect(200)).body;
const mkSchedule = async (code: string, extra: Record<string, unknown> = {}) =>
  (await as('rita').post('/api/v1/retention-schedules').send({ code, name: `Schedule ${code}`, trigger: 'created', period: 'P7Y', action: 'destroy', approvalRequired: true, ...extra }).expect(201)).body as {
    id: string;
    code: string;
    rowVersion: number;
  };
const assign = (sid: string, targetType: string, targetId: string, who = 'rita') => as(who).post(`/api/v1/retention-schedules/${sid}/assignments`).send({ targetType, targetId });
const unassign = (sid: string, targetType: string, targetId: string) => as('rita').delete(`/api/v1/retention-schedules/${sid}/assignments/${targetType}/${targetId}`);
const code = async (id: string) => (await records(id)).retention?.schedule.code ?? null;
const eventFor = (type: string, documentId: string) => ({ type, documentId, aggregate: { type: 'document', id: documentId }, payload: { documentId } }) as unknown as EventEnvelope;

describe('retention schedules (T14.01)', () => {
  it('CRUD with validation, uniqueness and permission', async () => {
    const s = await mkSchedule('INV-7Y');
    expect(s.code).toBe('INV-7Y');
    const full = (await as('rita').get(`/api/v1/retention-schedules/${s.id}`).expect(200)).body;
    expect(full).toMatchObject({ period: 'P7Y', periodParts: { years: 7, months: 0, days: 0 }, trigger: 'created', action: 'destroy', approvalRequired: true, assignments: { templates: 0, folders: 0, documents: 0 } });
    expect((await as('rita').post('/api/v1/retention-schedules').send({ code: 'inv-7y', name: 'dup', trigger: 'created', period: 'P1Y', action: 'review' }).expect(409)).body.code).toBe('NAME_CONFLICT');
    await as('rita').post('/api/v1/retention-schedules').send({ code: 'BAD', name: 'x', trigger: 'created', period: '7 years', action: 'review' }).expect(400);
    await as('rita').post('/api/v1/retention-schedules').send({ code: 'BAD', name: 'x', trigger: 'created', period: 'P7Y', periodParts: { years: 7, months: 0, days: 0 }, action: 'review' }).expect(400);
    const parts = await as('rita').post('/api/v1/retention-schedules').send({ code: 'PARTS', name: 'x', trigger: 'filed', periodParts: { years: 1, months: 6, days: 0 }, action: 'review', approvalRequired: false }).expect(201);
    expect(parts.body.period).toBe('P1Y6M');
    expect((await as('alice').get('/api/v1/retention-schedules').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    expect((await as('admin').post('/api/v1/retention-schedules').send({ code: 'X', name: 'x', trigger: 'created', period: 'P1Y', action: 'review' }).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    const list = (await as('rita').get('/api/v1/retention-schedules?limit=1').expect(200)).body;
    expect(list.items).toHaveLength(1);
    expect(list.nextCursor).toBeTruthy();
    expect((await as('rita').get('/api/v1/retention-schedules?q=inv').expect(200)).body.items.map((i: { code: string }) => i.code)).toEqual(['INV-7Y']);
    await as('rita').patch(`/api/v1/retention-schedules/${s.id}`).send({ name: 'Invoices, 7 years' }).expect(428);
    await as('rita').patch(`/api/v1/retention-schedules/${s.id}`).set('If-Match', 'W/"9"').send({ name: 'x' }).expect(412);
    await as('rita').patch(`/api/v1/retention-schedules/${s.id}`).set('If-Match', 'W/"0"').send({ name: 'Invoices, 7 years' }).expect(200);
    expect((await as('gina', globex).get(`/api/v1/retention-schedules/${s.id}`).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    await as('rita').delete(`/api/v1/retention-schedules/${parts.body.id}`).expect(204);
    await as('rita').get(`/api/v1/retention-schedules/${parts.body.id}`).expect(404);
  });

  it('resolves document > nearest folder > template, with the clock and the source, and recomputes on every change', async () => {
    const tplSched = await mkSchedule('TPL-1Y', { period: 'P1Y' });
    const folderSched = await mkSchedule('FOLD-3Y', { period: 'P3Y' });
    const subSched = await mkSchedule('SUB-5Y', { period: 'P5Y' });
    const docSched = await mkSchedule('DOC-10Y', { period: 'P10Y' });
    const d = await file('inv-resolve-1');
    const other = await file('plain-resolve', folders.misc!, false);
    expect(await code(d)).toBeNull();
    const a = (await assign(tplSched.id, 'template', invoiceTemplate).expect(201)).body;
    expect(a).toMatchObject({ targetType: 'template', targetName: 'Invoice', recomputeQueued: false });
    let r = await records(d);
    expect(r.retention).toMatchObject({ schedule: { code: 'TPL-1Y', trigger: 'created' }, source: { type: 'template', id: invoiceTemplate, name: 'Invoice' }, awaitingTrigger: false });
    const created = new Date((await doc(d)).createdAt);
    expect(new Date(r.retention.dueAt).getUTCFullYear()).toBe(created.getUTCFullYear() + 1);
    expect(await code(other)).toBeNull();
    await assign(folderSched.id, 'folder', folders.finance!).expect(201);
    r = await records(d);
    expect(r.retention.schedule.code).toBe('FOLD-3Y');
    expect(r.retention.source).toMatchObject({ type: 'folder', id: folders.finance });
    expect(await code(other)).toBe('FOLD-3Y');
    await assign(subSched.id, 'folder', folders.invoices!).expect(201);
    expect(await code(d)).toBe('SUB-5Y');
    expect(await code(other)).toBe('FOLD-3Y');
    await assign(docSched.id, 'document', d, 'vic').expect(403);
    await assign(docSched.id, 'document', d).expect(201);
    r = await records(d);
    expect(r.retention.schedule.code).toBe('DOC-10Y');
    expect(r.retention.source).toMatchObject({ type: 'document', id: d });
    expect(new Date(r.retention.dueAt).getUTCFullYear()).toBe(created.getUTCFullYear() + 10);
    const list = (await as('rita').get(`/api/v1/retention-schedules/${subSched.id}/assignments`).expect(200)).body.items;
    expect(list).toEqual([expect.objectContaining({ targetType: 'folder', targetId: folders.invoices, targetName: 'Invoices 2026', targetPath: expect.stringContaining('Finance') })]);
    expect((await as('rita').get(`/api/v1/retention-schedules/${docSched.id}`).expect(200)).body.assignments).toEqual({ templates: 0, folders: 0, documents: 1 });
    await as('rita').delete(`/api/v1/retention-schedules/${docSched.id}`).expect(409);
    await unassign(docSched.id, 'document', d).expect(204);
    expect(await code(d)).toBe('SUB-5Y');
    await unassign(subSched.id, 'folder', folders.invoices!).expect(204);
    expect(await code(d)).toBe('FOLD-3Y');
    await unassign(folderSched.id, 'folder', folders.finance!).expect(204);
    expect(await code(d)).toBe('TPL-1Y');
    await unassign(tplSched.id, 'template', invoiceTemplate).expect(204);
    expect(await code(d)).toBeNull();
    await unassign(tplSched.id, 'template', invoiceTemplate).expect(404);
    // changing the period recomputes
    await assign(tplSched.id, 'template', invoiceTemplate).expect(201);
    const before = (await records(d)).retention.dueAt;
    await as('rita').patch(`/api/v1/retention-schedules/${tplSched.id}`).set('If-Match', 'W/"0"').send({ periodParts: { years: 2, months: 0, days: 0 } }).expect(200);
    const after = (await records(d)).retention.dueAt;
    expect(new Date(after).getUTCFullYear()).toBe(new Date(before).getUTCFullYear() + 1);
    // moving the document re-resolves (the records consumer, called directly like the worker does)
    await assign(folderSched.id, 'folder', folders.other!).expect(201);
    const moved = await as('alice').post(`/api/v1/documents/${d}/move`).set('If-Match', await etagOf(d)).send({ targetFolderId: folders.other }).expect(200);
    expect(moved.body.folderId).toBe(folders.other);
    await acme.withTenant((trx) => app.get(RecordsService).handleEvent(trx, eventFor('document.moved', d)));
    expect(await code(d)).toBe('FOLD-3Y');
    await unassign(folderSched.id, 'folder', folders.other!).expect(204);
    await unassign(tplSched.id, 'template', invoiceTemplate).expect(204);
  });

  it('impact preview: counts, overridden by nearer assignments, and a sample; nothing is written', async () => {
    const s = await mkSchedule('IMP-1Y', { period: 'P1Y' });
    const near = await mkSchedule('IMP-NEAR', { period: 'P2Y' });
    const a = await file('imp-a', folders.invoices!);
    const b = await file('imp-b', folders.invoices!);
    await file('imp-c', folders.misc!);
    await assign(near.id, 'document', b).expect(201);
    const before = await records(a);
    const imp = (await as('rita').post(`/api/v1/retention-schedules/${s.id}/impact`).send({ targetType: 'folder', targetId: folders.invoices }).expect(200)).body;
    expect(imp.overridden).toBeGreaterThanOrEqual(1);
    expect(imp.affected).toBeGreaterThanOrEqual(1);
    expect(imp.inScope).toBe(imp.affected + imp.overridden + imp.unchanged);
    expect(imp.sample.length).toBeLessThanOrEqual(10);
    expect(imp.sample.map((x: { id: string }) => x.id)).toContain(a);
    expect(imp.sample.map((x: { id: string }) => x.id)).not.toContain(b);
    const tplImpact = (await as('rita').post(`/api/v1/retention-schedules/${s.id}/impact`).send({ targetType: 'template', targetId: invoiceTemplate }).expect(200)).body;
    expect(tplImpact.inScope).toBeGreaterThanOrEqual(3);
    const docImpact = (await as('rita').post(`/api/v1/retention-schedules/${s.id}/impact`).send({ targetType: 'document', targetId: b }).expect(200)).body;
    expect(docImpact).toMatchObject({ inScope: 1, affected: 1, changing: 1, overridden: 0 });
    await as('rita').post(`/api/v1/retention-schedules/${s.id}/impact`).send({ targetType: 'folder', targetId: newId() }).expect(400);
    expect(await records(a)).toEqual(before);
    await unassign(near.id, 'document', b).expect(204);
  });

  it('the `declared` trigger starts the clock at the declaration; `event` stays pending', async () => {
    const dec = await mkSchedule('DEC-1Y', { trigger: 'declared', period: 'P1Y' });
    const ev = await mkSchedule('EVT-1Y', { trigger: 'event', period: 'P1Y' });
    const d = await file('declared-clock', folders.misc!, false);
    await assign(dec.id, 'document', d).expect(201);
    let r = await records(d);
    expect(r.retention).toMatchObject({ awaitingTrigger: true, startAt: null, dueAt: null });
    await as('rita').post(`/api/v1/documents/${d}/declare-record`).send({}).expect(200);
    r = await records(d);
    expect(r.retention.awaitingTrigger).toBe(false);
    expect(new Date(r.retention.dueAt).getUTCFullYear()).toBe(new Date(r.declaredAt).getUTCFullYear() + 1);
    const e = await file('event-clock', folders.misc!, false);
    await assign(ev.id, 'document', e).expect(201);
    expect((await records(e)).retention).toMatchObject({ awaitingTrigger: true, dueAt: null });
  });
});

describe('declare record (T14.03)', () => {
  it('freezes content and metadata with 409 RECORD_FROZEN on every mutating path', async () => {
    const d = await file('record-1');
    expect((await records(d)).canDeclare).toBe(true);
    expect((await records(d, 'vic')).canDeclare).toBe(false);
    await as('vic').post(`/api/v1/documents/${d}/declare-record`).send({}).expect(403);
    await as('alice').post(`/api/v1/documents/${d}/checkout`).expect(200);
    const res = await as('rita').post(`/api/v1/documents/${d}/declare-record`).send({ reason: 'Signed contract' }).expect(409);
    expect(res.body.code).toBe('DOCUMENT_LOCKED');
    await as('alice').delete(`/api/v1/documents/${d}/checkout`).expect(204);
    const ok = await as('rita').post(`/api/v1/documents/${d}/declare-record`).set('If-Match', await etagOf(d, 'rita')).send({ reason: 'Signed contract' }).expect(200);
    expect(ok.body).toMatchObject({ status: 'retained', isRecord: true, lock: null });
    expect(ok.body.actions.editContent).toEqual({ allowed: false, reason: { code: 'RECORD_FROZEN' } });
    expect(ok.body.actions.delete.reason).toEqual({ code: 'RECORD_FROZEN' });
    expect(await records(d)).toMatchObject({ isRecord: true, canDeclare: false, declaredBy: { id: ids.rita } });
    await as('rita').post(`/api/v1/documents/${d}/declare-record`).send({}).expect(200);
    const frozen = async (r: request.Test) => {
      const out = await r;
      expect([out.status, out.body.code, out.body.detail, JSON.stringify(out.body.errors ?? null)]).toEqual([409, 'RECORD_FROZEN', expect.anything(), 'null']);
    };
    const etag = await etagOf(d);
    await frozen(as('alice').post(`/api/v1/documents/${d}/checkout`));
    await frozen(as('alice').post(`/api/v1/documents/${d}/checkin`).set('Idempotency-Key', newId()).send({ uploadId: newId() }));
    await frozen(as('alice').patch(`/api/v1/documents/${d}`).set('If-Match', etag).send({ name: 'renamed' }));
    await frozen(as('alice').post(`/api/v1/documents/${d}/move`).set('If-Match', etag).send({ targetFolderId: folders.misc }));
    await frozen(as('alice').post(`/api/v1/documents/${d}/versions/1/restore`).set('If-Match', etag).send({}));
    await frozen(as('alice').delete(`/api/v1/documents/${d}`).set('If-Match', etag));
    await frozen(as('alice').put(`/api/v1/documents/${d}/metadata`).set('If-Match', 'W/"1"').send({ values: { invoice_no: 'zzz' } }));
    await frozen(as('alice').put(`/api/v1/documents/${d}/template`).set('If-Match', 'W/"1"').send({ templateId: invoiceTemplate }));
    await frozen(as('alice').put(`/api/v1/documents/${d}/tags`).send({ tags: ['x'] }));
    const target = await file('record-link-target', folders.misc!, false);
    await frozen(as('alice').post(`/api/v1/documents/${d}/links`).send({ targetId: target, type: 'related' }));
    await frozen(as('alice').post(`/api/v1/documents/${d}/annotations`).send({ type: 'redaction', geometry: { page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, payload: { reasonCode: 'pii' } }));
    await frozen(as('alice').post(`/api/v1/documents/${d}/versions/1/redactions/apply`).send({ reason: 'GDPR' }));
    const row = (await as('alice').get(`/api/v1/folders/${folders.invoices}/children`).expect(200)).body.items.find((i: { id: string }) => i.id === d);
    expect(row).toMatchObject({ status: 'retained', isRecord: true, actions: { delete: { allowed: false, reason: { code: 'RECORD_FROZEN' } } } });
  });

  it('only an active document can be declared', async () => {
    const d = await file('record-trashed');
    await as('alice').delete(`/api/v1/documents/${d}`).set('If-Match', await etagOf(d)).expect(200);
    // a trashed document keeps READ_META and DELETE only: manageRecords is gone, so 403
    await as('rita').post(`/api/v1/documents/${d}/declare-record`).send({}).expect(403);
  });
});

describe('legal holds (T14.04)', () => {
  it('create on a folder: items materialised, DTOs carry the holds, delete refuses with the hold names, release lifts it', async () => {
    const a = await file('hold-a', folders.misc!, false);
    const b = await file('hold-b', folders.misc!, false);
    const outside = await file('hold-outside', folders.other!, false);
    expect((await as('alice').get('/api/v1/legal-holds').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    await as('rita').post('/api/v1/legal-holds').send({ name: 'Bad', scope: { folders: [{ id: newId() }] } }).expect(400);
    await as('rita').post('/api/v1/legal-holds').send({ name: 'Empty', scope: {} }).expect(400);
    const hold = (await as('rita').post('/api/v1/legal-holds').send({ name: 'Case 2026-17', description: 'Litigation', scope: { folders: [{ id: folders.misc }] } }).expect(201)).body;
    expect(hold).toMatchObject({ name: 'Case 2026-17', status: 'active', scopeLabels: { folders: [{ name: 'Misc', recursive: true }] } });
    expect(hold.itemCount).toBeGreaterThanOrEqual(2);
    expect((await as('rita').post('/api/v1/legal-holds').send({ name: 'case 2026-17', scope: { documents: [a] } }).expect(409)).body.code).toBe('NAME_CONFLICT');
    const dto = await doc(a);
    expect(dto).toMatchObject({ legalHold: true, holds: [{ id: hold.id, name: 'Case 2026-17' }] });
    expect(dto.actions.delete).toEqual({ allowed: false, reason: { code: 'LEGAL_HOLD_ACTIVE', holds: [{ id: hold.id, name: 'Case 2026-17' }] } });
    expect(dto.actions.editContent.allowed).toBe(true);
    const row = (await as('alice').get(`/api/v1/folders/${folders.misc}/children`).expect(200)).body.items.find((i: { id: string }) => i.id === a);
    expect(row).toMatchObject({ legalHold: true, holds: [{ name: 'Case 2026-17' }], actions: { delete: { allowed: false } } });
    expect((await doc(outside)).holds).toEqual([]);
    const items = (await as('rita').get(`/api/v1/legal-holds/${hold.id}/items?limit=1`).expect(200)).body;
    expect(items.total).toBe(hold.itemCount);
    expect(items.items).toHaveLength(1);
    expect(items.nextCursor).toBeTruthy();
    const all = (await as('rita').get(`/api/v1/legal-holds/${hold.id}/items`).expect(200)).body;
    expect(all.items.map((i: { documentId: string }) => i.documentId)).toEqual(expect.arrayContaining([a, b]));
    expect(all.items[0]).toMatchObject({ source: 'folder', folderPath: expect.stringContaining('Misc') });
    const r = await as('alice').delete(`/api/v1/documents/${a}`).set('If-Match', await etagOf(a)).expect(409);
    expect(r.body).toMatchObject({ code: 'LEGAL_HOLD_ACTIVE', holds: [{ id: hold.id, name: 'Case 2026-17' }] });
    expect(r.body.detail).toContain('Case 2026-17');
    // a document filed into the held folder AFTER the hold is protected at once (live guard), then materialised by the consumer
    const late = await file('hold-late', folders.misc!, false);
    await as('alice').delete(`/api/v1/documents/${late}`).set('If-Match', await etagOf(late)).expect(409);
    await acme.withTenant((trx) => app.get(RecordsService).handleEvent(trx, eventFor('document.filed', late)));
    const flag = await acme.withTenant((trx) => trx.selectFrom('document').select('legal_hold').where('id', '=', late).executeTakeFirstOrThrow());
    expect(flag.legal_hold).toBe(true);
    // a document moved out of the held folder stays held
    await as('alice').post(`/api/v1/documents/${b}/move`).set('If-Match', await etagOf(b)).send({ targetFolderId: folders.other }).expect(200);
    await as('alice').delete(`/api/v1/documents/${b}`).set('If-Match', await etagOf(b)).expect(409);
    // a second hold; releasing the first leaves the document held by the second
    const second = (await as('rita').post('/api/v1/legal-holds').send({ name: 'Second', scope: { documents: [a] } }).expect(201)).body;
    await as('rita').post(`/api/v1/legal-holds/${hold.id}/release`).send({}).expect(400);
    const rel = await as('rita').post(`/api/v1/legal-holds/${hold.id}/release`).send({ reason: 'Case closed' }).expect(200);
    expect(rel.body).toMatchObject({ status: 'released', releaseReason: 'Case closed', releasedBy: { id: ids.rita } });
    expect((await doc(a)).holds).toEqual([{ id: second.id, name: 'Second' }]);
    expect((await as('alice').delete(`/api/v1/documents/${a}`).set('If-Match', await etagOf(a)).expect(409)).body.holds).toEqual([{ id: second.id, name: 'Second' }]);
    await as('rita').post(`/api/v1/legal-holds/${hold.id}/release`).send({ reason: 'again' }).expect(409);
    await as('rita').patch(`/api/v1/legal-holds/${hold.id}`).set('If-Match', 'W/"1"').send({ name: 'x' }).expect(409);
    await as('rita').post(`/api/v1/legal-holds/${second.id}/release`).send({ reason: 'done' }).expect(200);
    expect((await doc(a)).legalHold).toBe(false);
    await as('alice').delete(`/api/v1/documents/${a}`).set('If-Match', await etagOf(a)).expect(200);
    await as('alice').delete(`/api/v1/documents/${b}`).set('If-Match', await etagOf(b)).expect(200);
    expect((await as('rita').get('/api/v1/legal-holds?status=released').expect(200)).body.items.map((h: { name: string }) => h.name)).toEqual(expect.arrayContaining(['Case 2026-17', 'Second']));
  });

  it('update re-materialises the scope; recursive folders cover subfolders; a held record keeps both guards', async () => {
    const child = await folder('Misc child', folders.misc!, [{ principalType: 'group', principalId: groups.finance!, rights: rightsOf('owner') }]);
    const inChild = await file('deep-doc', child, false);
    const inInvoices = await file('inv-doc', folders.invoices!, false);
    const hold = (await as('rita').post('/api/v1/legal-holds').send({ name: 'Recursive', scope: { folders: [{ id: folders.misc, recursive: true }] } }).expect(201)).body;
    expect((await doc(inChild)).holds.map((h: { name: string }) => h.name)).toEqual(['Recursive']);
    const etag = (await as('rita').get(`/api/v1/legal-holds/${hold.id}`).expect(200)).headers.etag as string;
    const upd = (await as('rita').patch(`/api/v1/legal-holds/${hold.id}`).set('If-Match', etag).send({ scope: { folders: [{ id: folders.misc, recursive: false }], documents: [inInvoices] } }).expect(200)).body;
    expect(upd.scopeLabels.documents).toEqual([{ id: inInvoices, name: 'inv-doc' }]);
    expect((await doc(inChild)).legalHold).toBe(false);
    expect((await doc(inInvoices)).holds).toHaveLength(1);
    await as('alice').delete(`/api/v1/documents/${inChild}`).set('If-Match', await etagOf(inChild)).expect(200);
    await as('rita').post(`/api/v1/documents/${inInvoices}/declare-record`).send({}).expect(200);
    expect((await as('alice').delete(`/api/v1/documents/${inInvoices}`).set('If-Match', await etagOf(inInvoices)).expect(409)).body.code).toBe('LEGAL_HOLD_ACTIVE');
    await as('rita').post(`/api/v1/legal-holds/${hold.id}/release`).send({ reason: 'x' }).expect(200);
    expect((await as('alice').delete(`/api/v1/documents/${inInvoices}`).set('If-Match', await etagOf(inInvoices)).expect(409)).body.code).toBe('RECORD_FROZEN');
  });

  it('a saved-search scope is evaluated as the system and reconciled add-only', async () => {
    const n1 = await file('searchable zebra one', folders.misc!, false);
    const n2 = await file('searchable zebra two', folders.other!, false);
    const n3 = await file('plain document', folders.misc!, false);
    const reindex = () => app.get(SearchIndexer).reindexAll((fn) => acme.withTenant(fn));
    await reindex();
    const ss = (await as('alice').post('/api/v1/saved-searches').send({ name: 'Zebras', query: { q: 'zebra' } }).expect(201)).body;
    const hold = (await as('rita').post('/api/v1/legal-holds').send({ name: 'Search hold', scope: { searches: [{ id: ss.id }] } }).expect(201)).body;
    expect(hold.scopeLabels.searches).toEqual([{ id: ss.id, name: 'Zebras' }]);
    expect(hold.itemCount).toBe(2);
    expect((await doc(n1)).legalHold).toBe(true);
    expect((await doc(n2)).legalHold).toBe(true);
    expect((await doc(n3)).legalHold).toBe(false);
    const n4 = await file('another zebra', folders.misc!, false);
    expect((await doc(n4)).legalHold).toBe(false);
    await reindex();
    expect((await as('rita').post(`/api/v1/legal-holds/${hold.id}/reconcile`).expect(200)).body).toEqual({ queued: false, items: 3 });
    expect((await doc(n4)).legalHold).toBe(true);
    const sweep = await acme.withTenant((trx) => app.get(HoldsService).reconcileAll(trx));
    expect(sweep.added).toBe(0);
  });
});

describe('isolation and audit', () => {
  it('other tenants have no access; every mutation is audited', async () => {
    const s = await mkSchedule('ISO-1Y', { period: 'P1Y' });
    await as('gina', globex).post(`/api/v1/retention-schedules/${s.id}/impact`).send({ targetType: 'template', targetId: invoiceTemplate }).expect(403);
    const actions = await acme.withTenant(async (trx) => (await trx.selectFrom('audit_event').select('action').execute()).map((r) => r.action));
    for (const a of ['retention_schedule.created', 'retention_schedule.updated', 'retention_schedule.assigned', 'retention_schedule.unassigned', 'document.record_declared', 'legal_hold.created', 'legal_hold.released']) {
      expect(actions, a).toContain(a);
    }
  });
});
