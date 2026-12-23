/**
 * Phase 6 CORE integration (Testcontainers Postgres + test issuer): annotations with their rights rules (T6.01), the
 * stamp catalogue (T6.02), bulk operations through the worker entry point (T6.03), isolation, audit and outbox.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, OperationsService, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { Db, sql } from '@dms/db';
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
const docs: Record<string, string> = {};
const folders: Record<string, string> = {};
const groups: Record<string, string> = {};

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
const geo = (page = 1, x = 0.1, y = 0.2, w = 0.3, h = 0.05) => ({ page, x, y, w, h });

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance'], 'acme'],
  ['carol', 'Carol Contrib', 'carol@acme.test', ['/contrib'], 'acme'],
  ['vic', 'Vic Viewer', 'vic@acme.test', ['/viewers'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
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
  // Install pg-boss (the worker does this at start-up) so POST /operations can enqueue its job.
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
  const adminRole = await acme.withTenant(async (trx) => (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id);
  const entry = (principalType: string, principalId: string, p: PresetName = 'owner') => ({ principalType, principalId, rights: rightsOf(p) });
  folders.finance = await folder('Finance', acme.rootFolderId, [entry('group', groups.finance!), entry('role', adminRole), entry('group', groups.contrib!, 'contributor'), entry('group', groups.viewers!, 'viewer')]);
  folders.archive = await folder('Archive', acme.rootFolderId, [entry('group', groups.finance!), entry('role', adminRole)]);
  // Read-only for alice: her moves and deletes there fail ACL_DENIED.
  folders.readonly = await folder('Read only', acme.rootFolderId, [entry('group', groups.finance!, 'viewer'), entry('role', adminRole)]);
  docs.inv = await ingest(folders.finance!, 'ACME INV-4471', 3);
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

async function ingest(folderId: string, name: string, pageCount = 1, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

const annUrl = (doc: string, aid = '') => `/api/v1/documents/${doc}/annotations${aid ? `/${aid}` : ''}`;
const stampId = async (label: string) => ((await as('alice').get('/api/v1/stamps').expect(200)).body.items as { id: string; label: string }[]).find((s) => s.label === label)!.id;

// ---- stamps (T6.02) ----

describe('stamp catalogue (T6.02)', () => {
  it('every tenant is seeded with the four default stamps, readable by any signed-in user', async () => {
    const r = await as('vic').get('/api/v1/stamps').expect(200);
    expect(r.body.items.map((s: { label: string }) => s.label)).toEqual(['APPROVED', 'REJECTED', 'PAID', 'CONFIDENTIAL']);
    expect(r.body.items[0]).toMatchObject({ color: '#1f8a4c', rowVersion: 0 });
    const g = await as('gina', globex).get('/api/v1/stamps').expect(200);
    expect(g.body.items).toHaveLength(4);
    expect(g.body.items.filter((s: { id: string }) => r.body.items.some((x: { id: string }) => x.id === s.id))).toEqual([]);
    await http().get('/api/v1/stamps').set('Host', `${acme.domain}:8080`).expect(401);
  });

  it('admin CRUD needs admin.stamps (the Administrator role has it); duplicates conflict; If-Match is required', async () => {
    await as('alice').post('/api/v1/stamps').send({ label: 'DRAFT', color: '#888888' }).expect(403);
    const created = await as('admin').post('/api/v1/stamps').send({ label: 'DRAFT', color: '#888888' }).expect(201);
    expect(created.body).toMatchObject({ label: 'DRAFT', color: '#888888', sortOrder: 50, rowVersion: 0 });
    await as('admin').post('/api/v1/stamps').send({ label: 'draft', color: '#888888' }).expect(409);
    await as('admin').post('/api/v1/stamps').send({ label: 'BAD', color: 'red' }).expect(400);
    const id = created.body.id as string;
    await as('admin').patch(`/api/v1/stamps/${id}`).send({ color: '#111111' }).expect(428);
    await as('admin').patch(`/api/v1/stamps/${id}`).set('If-Match', 'W/"9"').send({ color: '#111111' }).expect(412);
    await as('alice').patch(`/api/v1/stamps/${id}`).set('If-Match', 'W/"0"').send({ color: '#111111' }).expect(403);
    const upd = await as('admin').patch(`/api/v1/stamps/${id}`).set('If-Match', 'W/"0"').send({ color: '#111111', label: 'DRAFT v2' }).expect(200);
    expect(upd.body).toMatchObject({ label: 'DRAFT v2', color: '#111111', rowVersion: 1 });
    await as('alice').delete(`/api/v1/stamps/${id}`).expect(403);
    await as('admin').delete(`/api/v1/stamps/${id}`).expect(204);
    await as('admin').delete(`/api/v1/stamps/${id}`).expect(404);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('resource_type', '=', 'stamp').where('outcome', '=', 'success').execute());
    expect(audit.map((a) => a.action).sort()).toEqual(['stamp.created', 'stamp.deleted', 'stamp.updated']);
  });
});

// ---- annotations (T6.01) ----

describe('annotations (T6.01)', () => {
  const made: Record<string, string> = {};

  it('creates the four kinds on the current version, with ETag, author and canEdit', async () => {
    const h = await as('alice')
      .post(annUrl(docs.inv!))
      .send({ type: 'highlight', geometry: { ...geo(1, 0.1, 0.1, 0.5, 0.06), rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.02 }, { x: 0.1, y: 0.14, w: 0.3, h: 0.02 }] }, color: '#ffe98a', payload: { text: 'Total' } })
      .expect(201);
    expect(h.headers.etag).toBe('W/"0"');
    expect(h.headers.location).toContain(`/annotations/${h.body.id}`);
    expect(h.body).toMatchObject({ type: 'highlight', status: 'active', page: 1, versionNo: 1, color: '#ffe98a', payload: { text: 'Total' }, author: { id: ids.alice }, canEdit: true, rowVersion: 0 });
    expect(h.body.geometry.rects).toHaveLength(2);
    made.highlight = h.body.id;
    const n = await as('carol').post(annUrl(docs.inv!)).send({ type: 'note', geometry: geo(2), payload: { text: 'check VAT' } }).expect(201);
    made.note = n.body.id;
    const s = await as('alice').post(annUrl(docs.inv!)).send({ type: 'stamp', geometry: geo(1, 0.6, 0.7, 0.2, 0.1), payload: { stampId: await stampId('APPROVED') } }).expect(201);
    expect(s.body.payload).toMatchObject({ label: 'APPROVED', color: '#1f8a4c' });
    made.stamp = s.body.id;
    const r = await as('alice').post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(3, 0, 0, 1, 1) }).expect(201);
    expect(r.body.payload).toEqual({});
    made.rectangle = r.body.id;
  });

  it('validates geometry, payload and type-specific rules (400 with field paths)', async () => {
    const bad = async (body: unknown) => (await as('alice').post(annUrl(docs.inv!)).send(body as object).expect(400)).body;
    expect((await bad({ type: 'note', geometry: geo(1, 0.9, 0.2, 0.3, 0.1), payload: { text: 'x' } })).errors.length).toBeGreaterThan(0);
    expect((await bad({ type: 'note', geometry: geo(4), payload: { text: 'x' } })).errors).toEqual([{ path: 'geometry.page', message: 'The version has 3 page(s)' }]);
    expect((await bad({ type: 'note', geometry: geo(1) })).errors[0].path).toContain('payload');
    expect((await bad({ type: 'rectangle', geometry: { ...geo(1), rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }] } })).errors[0].path).toBe('geometry.rects');
    expect((await bad({ type: 'stamp', geometry: geo(1), payload: { stampId: newId() } })).errors[0].path).toBe('payload.stampId');
    await bad({ type: 'redaction', geometry: geo(1), payload: {} });
    await bad({ type: 'highlight', geometry: geo(1), color: 'yellow' });
    await bad({ type: 'weird', geometry: geo(1) });
  });

  it('lists in reading order, filters by type and page, and reports canEdit per caller', async () => {
    const all = await as('vic').get(annUrl(docs.inv!)).expect(200);
    expect(all.body).toMatchObject({ versionNo: 1, isCurrent: true });
    expect(all.body.items.map((a: { type: string; page: number }) => `${a.page}:${a.type}`)).toEqual(['1:highlight', '1:stamp', '2:note', '3:rectangle']);
    expect(all.body.items.every((a: { canEdit: boolean }) => !a.canEdit)).toBe(true);
    const notes = await as('alice').get(`${annUrl(docs.inv!)}?type=note,stamp`).expect(200);
    expect(notes.body.items.map((a: { type: string }) => a.type)).toEqual(['stamp', 'note']);
    expect((await as('alice').get(`${annUrl(docs.inv!)}?page=3`).expect(200)).body.items).toHaveLength(1);
    await as('alice').get(`${annUrl(docs.inv!)}?type=bogus`).expect(400);
    const carol = await as('carol').get(annUrl(docs.inv!)).expect(200);
    expect(carol.body.items.filter((a: { canEdit: boolean }) => a.canEdit).map((a: { type: string }) => a.type)).toEqual(['note']);
    const one = await as('alice').get(annUrl(docs.inv!, made.note)).expect(200);
    expect(one.headers.etag).toBe('W/"0"');
    expect(one.body.canEdit).toBe(true); // alice owns the folder: MANAGE_ACL
  });

  it('rights: viewers read but cannot write; strangers get 404; redaction needs REDACT', async () => {
    await as('vic').post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(1) }).expect(403);
    await as('ivan').get(annUrl(docs.inv!)).expect(404);
    await as('ivan').post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(1) }).expect(404);
    await as('ivan').get(annUrl(docs.inv!, made.note)).expect(404);
    await as('carol').post(annUrl(docs.inv!)).send({ type: 'redaction', geometry: geo(1), payload: { reasonCode: 'pii' } }).expect(403);
    const red = await as('alice').post(annUrl(docs.inv!)).send({ type: 'redaction', geometry: geo(1, 0.3, 0.8, 0.4, 0.04), payload: { reasonCode: 'financial', comment: 'IBAN' } }).expect(201);
    expect(red.body).toMatchObject({ type: 'redaction', status: 'pending', payload: { reasonCode: 'financial', comment: 'IBAN' } });
    made.redaction = red.body.id;
    const only = await as('vic').get(`${annUrl(docs.inv!)}?type=redaction`).expect(200);
    expect(only.body.items).toHaveLength(1);
    const denied = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('details').where('action', '=', 'document.access_denied').where('document_id', '=', docs.inv!).execute());
    expect(denied.length).toBeGreaterThanOrEqual(2);
  });

  it('edit and delete: the author or a MANAGE_ACL holder; If-Match required; type never changes', async () => {
    await as('carol').patch(annUrl(docs.inv!, made.note)).send({ payload: { text: 'check the VAT' } }).expect(428);
    await as('carol').patch(annUrl(docs.inv!, made.note)).set('If-Match', 'W/"5"').send({ payload: { text: 'x' } }).expect(412);
    const ok = await as('carol').patch(annUrl(docs.inv!, made.note)).set('If-Match', 'W/"0"').send({ payload: { text: 'check the VAT' }, color: '#ffcc00' }).expect(200);
    expect(ok.headers.etag).toBe('W/"1"');
    expect(ok.body).toMatchObject({ payload: { text: 'check the VAT' }, color: '#ffcc00', rowVersion: 1 });
    // carol (contributor) cannot touch alice's items; a viewer cannot touch anything.
    await as('carol').patch(annUrl(docs.inv!, made.stamp)).set('If-Match', 'W/"0"').send({ color: '#000000' }).expect(403);
    await as('carol').delete(annUrl(docs.inv!, made.stamp)).expect(403);
    await as('vic').patch(annUrl(docs.inv!, made.note)).set('If-Match', 'W/"1"').send({ color: '#000000' }).expect(403);
    // alice manages the folder ACL: she can change carol's note, and clear its colour.
    const cleared = await as('alice').patch(annUrl(docs.inv!, made.note)).set('If-Match', 'W/"1"').send({ color: null }).expect(200);
    expect(cleared.body.color).toBeNull();
    // the payload must fit the stored type; geometry moves keep page_no in sync.
    await as('alice').patch(annUrl(docs.inv!, made.note)).set('If-Match', 'W/"2"').send({ payload: { stampId: newId() } }).expect(400);
    const moved = await as('alice').patch(annUrl(docs.inv!, made.rectangle)).set('If-Match', 'W/"0"').send({ geometry: geo(2, 0.1, 0.1, 0.2, 0.2) }).expect(200);
    expect(moved.body.page).toBe(2);
    await as('alice').patch(annUrl(docs.inv!, made.rectangle)).set('If-Match', 'W/"1"').send({}).expect(400);
    // a payload-only change never touches the geometry (a highlight keeps its per-line rects).
    const hl = await as('alice').patch(annUrl(docs.inv!, made.highlight)).set('If-Match', 'W/"0"').send({ payload: { text: 'Total TTC' } }).expect(200);
    expect(hl.body.geometry.rects).toHaveLength(2);
    await as('carol').delete(annUrl(docs.inv!, made.note)).expect(204);
    await as('carol').delete(annUrl(docs.inv!, made.note)).expect(404);
    await as('alice').delete(annUrl(docs.inv!, made.stamp)).expect(204);
  });

  it('a stamp keeps its snapshot when the catalogue changes', async () => {
    const created = await as('admin').post('/api/v1/stamps').send({ label: 'TEMP', color: '#222222' }).expect(201);
    const a = await as('alice').post(annUrl(docs.inv!)).send({ type: 'stamp', geometry: geo(1), payload: { stampId: created.body.id } }).expect(201);
    await as('admin').delete(`/api/v1/stamps/${created.body.id}`).expect(204);
    expect((await as('alice').get(annUrl(docs.inv!, a.body.id)).expect(200)).body.payload).toMatchObject({ label: 'TEMP', color: '#222222' });
  });

  it('applied redactions are immutable', async () => {
    // A throwaway mark: the database refuses to take a mark back from `applied`, so it is deleted at the end (no trigger on DELETE).
    const tmp = (await as('alice').post(annUrl(docs.inv!)).send({ type: 'redaction', geometry: geo(1, 0.6, 0.6, 0.1, 0.04), payload: { reasonCode: 'pii' } }).expect(201)).body.id as string;
    await acme.withTenant((trx) => trx.updateTable('annotation').set({ status: 'applied' }).where('id', '=', tmp).execute());
    await as('alice').patch(annUrl(docs.inv!, tmp)).set('If-Match', 'W/"0"').send({ payload: { reasonCode: 'pii' } }).expect(409);
    await as('alice').delete(annUrl(docs.inv!, tmp)).expect(409);
    await expect(acme.withTenant((trx) => trx.updateTable('annotation').set({ status: 'pending' }).where('id', '=', tmp).execute())).rejects.toThrow(/applied redaction mark cannot be changed/);
    await acme.withTenant((trx) => trx.deleteFrom('annotation').where('id', '=', tmp).execute());
  });

  it('annotations belong to a version: older versions are read-only and a new version starts empty (D-19)', async () => {
    const before = (await as('alice').get(annUrl(docs.inv!)).expect(200)).body.items as { id: string }[];
    await acme.withTenant(async (trx) => {
      const v2 = newId();
      await trx
        .insertInto('document_version')
        .values({ tenant_id: acme.id, id: v2, document_id: docs.inv!, version_no: 2, original_blob_sha256: SHA1, mime: 'application/pdf', size_bytes: 1234, page_count: 3, source: 'checkin' })
        .execute();
      await trx.updateTable('document').set({ current_version_id: v2 }).where('id', '=', docs.inv!).execute();
    });
    const cur = await as('alice').get(annUrl(docs.inv!)).expect(200);
    expect(cur.body).toMatchObject({ versionNo: 2, isCurrent: true, items: [] });
    const old = await as('alice').get(`${annUrl(docs.inv!)}?version=1`).expect(200);
    expect(old.body).toMatchObject({ versionNo: 1, isCurrent: false });
    expect(old.body.items.map((a: { id: string }) => a.id).sort()).toEqual(before.map((a) => a.id).sort());
    expect(old.body.items.every((a: { canEdit: boolean }) => !a.canEdit)).toBe(true);
    await as('alice').get(`${annUrl(docs.inv!)}?version=9`).expect(404);
    const w = await as('alice').post(`${annUrl(docs.inv!)}?version=1`).send({ type: 'rectangle', geometry: geo(1) }).expect(409);
    expect(w.body.code).toBe('VERSION_NOT_CURRENT');
    await as('alice').patch(annUrl(docs.inv!, made.rectangle)).set('If-Match', 'W/"1"').send({ color: '#000000' }).expect(409);
    await as('alice').delete(annUrl(docs.inv!, made.rectangle)).expect(409);
    await as('alice').post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(1) }).expect(201);
  });

  it('audits every change and emits annotation.* events', async () => {
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action', 'version_no']).where('resource_type', '=', 'annotation').where('outcome', '=', 'success').execute());
    const count = (a: string) => audit.filter((r) => r.action === a).length;
    expect(count('annotation.created')).toBeGreaterThanOrEqual(7);
    expect(count('annotation.updated')).toBeGreaterThanOrEqual(3);
    expect(count('annotation.deleted')).toBeGreaterThanOrEqual(2);
    expect(audit.filter((r) => r.action === 'annotation.created').some((r) => r.version_no === 1)).toBe(true);
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['envelope']).where('aggregate_type', '=', 'annotation').execute());
    const types = new Set(events.map((e) => (e.envelope as { type: string }).type));
    expect([...types].sort()).toEqual(['annotation.created', 'annotation.deleted', 'annotation.updated']);
    expect(events[0]!.envelope).toMatchObject({ documentId: docs.inv, payload: { documentId: docs.inv } });
  });

  it('the list query uses annotation_version_idx (EXPLAIN under forced RLS, with statistics)', async () => {
    // Forced RLS hides planner statistics from dms_api: load a realistic volume, ANALYZE as the owner, then EXPLAIN
    // in a tenant transaction exactly as the service runs it.
    const doc = await ingest(folders.finance!, 'Explain me', 1);
    await acme.withTenant(async (trx) => {
      const dv = await trx.selectFrom('document_version').select('id').where('document_id', '=', doc).executeTakeFirstOrThrow();
      const extra: string[] = [];
      for (let i = 2; i <= 60; i += 1) {
        const id = newId();
        extra.push(id);
        await trx
          .insertInto('document_version')
          .values({ tenant_id: acme.id, id, document_id: doc, version_no: i, original_blob_sha256: SHA1, mime: 'application/pdf', size_bytes: 1, page_count: 1, source: 'checkin' })
          .execute();
      }
      for (const vid of [dv.id, ...extra]) {
        await sql`insert into annotation (tenant_id, id, document_id, version_id, version_no, page_no, type, geometry, author_id)
                  select ${acme.id}::uuid, gen_random_uuid(), ${doc}::uuid, ${vid}::uuid, 1, 1, 'rectangle', '{"page":1,"x":0,"y":0,"w":0.1,"h":0.1}'::jsonb, ${ids.alice!}::uuid
                  from generate_series(1, 100)`.execute(trx);
      }
    });
    const owner = Db.connect({ connectionString: db.url('dms_owner'), max: 1 });
    try {
      await owner.tx({ tenantId: acme.id }, (trx) => sql`analyze annotation`.execute(trx));
    } finally {
      await owner.destroy();
    }
    const versionId = await acme.withTenant(async (trx) => (await trx.selectFrom('document_version').select('id').where('document_id', '=', doc).where('version_no', '=', 7).executeTakeFirstOrThrow()).id);
    const plan = await acme.withTenant(async (trx) => {
      const r = await sql<{ 'QUERY PLAN': unknown }>`explain (format json)
        select id, document_id, version_id, page_no, type, status, geometry, payload, color, author_id, created_at, updated_at, row_version
          from annotation where version_id = ${versionId}::uuid order by page_no, created_at, id limit 2000`.execute(trx);
      return JSON.stringify(r.rows[0]!['QUERY PLAN']);
    });
    expect(plan).toContain('annotation_version_idx');
    expect(plan).not.toContain('Seq Scan');
  });
});

// ---- isolation ----

describe('annotations and operations across tenants', () => {
  it('another tenant sees 404 for documents, annotations and operations of acme', async () => {
    const aid = (await as('alice').post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(1) }).expect(201)).body.id as string;
    await as('gina', globex).get(annUrl(docs.inv!)).expect(404);
    await as('gina', globex).post(annUrl(docs.inv!)).send({ type: 'rectangle', geometry: geo(1) }).expect(404);
    await as('gina', globex).get(annUrl(docs.inv!, aid)).expect(404);
    await as('gina', globex).delete(annUrl(docs.inv!, aid)).expect(404);
    const op = await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: [newId()] }).expect(202);
    await as('gina', globex).get(`/api/v1/operations/${op.body.id}`).expect(404);
  });
});

// ---- bulk operations (T6.03) ----

describe('bulk operations (T6.03)', () => {
  const run = async (opId: string) => app.get(OperationsService).run(acme.id, opId);
  const where = async (doc: string) => (await as('alice').get(`/api/v1/documents/${doc}`).expect(200)).body.folderId as string;

  it('moves documents as the requester: per-item results, rights and counts; only the requester reads it', async () => {
    const a = await ingest(folders.finance!, 'bulk a');
    const b = await ingest(folders.finance!, 'bulk b');
    const c = await ingest(folders.finance!, 'bulk c');
    const ro = await ingest(folders.readonly!, 'bulk readonly', 1, 'admin');
    const missing = newId();
    const accepted = await as('alice').post('/api/v1/operations').send({ type: 'move', documentIds: [a, b, c, ro, missing, a], targetFolderId: folders.archive }).expect(202);
    expect(accepted.body).toEqual({ id: expect.any(String), status: 'queued' });
    expect(accepted.headers.location).toContain(`/operations/${accepted.body.id}`);
    const queued = await as('alice').get(`/api/v1/operations/${accepted.body.id}`).expect(200);
    expect(queued.body).toMatchObject({ type: 'move', status: 'queued', targetFolderId: folders.archive, counts: { total: 5, done: 0, failed: 0, pending: 5 } });
    await as('carol').get(`/api/v1/operations/${accepted.body.id}`).expect(404);
    await as('admin').get(`/api/v1/operations/${accepted.body.id}`).expect(404);
    await run(accepted.body.id);
    await run(accepted.body.id); // idempotent
    const done = await as('alice').get(`/api/v1/operations/${accepted.body.id}`).expect(200);
    expect(done.body).toMatchObject({ status: 'partial', counts: { total: 5, done: 3, failed: 2, pending: 0 } });
    expect(done.body.finishedAt).not.toBeNull();
    expect(done.body.items.map((i: { documentId: string; status: string; errorCode: string | null }) => [i.documentId, i.status, i.errorCode])).toEqual([
      [a, 'done', null],
      [b, 'done', null],
      [c, 'done', null],
      [ro, 'failed', 'ACL_DENIED'],
      [missing, 'failed', 'NOT_FOUND'],
    ]);
    expect(await where(a)).toBe(folders.archive);
    expect(await where(c)).toBe(folders.archive);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action', 'actor_id', 'document_id']).where('action', 'in', ['document.moved', 'operation.created', 'operation.completed']).execute());
    const moved = audit.filter((r) => r.action === 'document.moved' && [a, b, c].includes(r.document_id!));
    expect(moved).toHaveLength(3);
    expect(moved.every((r) => r.actor_id === ids.alice)).toBe(true);
    expect(audit.some((r) => r.action === 'operation.completed')).toBe(true);
  });

  it('a read-only item fails with ACL_DENIED, a legal hold blocks trash, a target without CREATE is refused up front', async () => {
    const hold = await ingest(folders.finance!, 'bulk hold');
    const ok = await ingest(folders.finance!, 'bulk trash');
    const viewOnly = await ingest(folders.readonly!, 'bulk viewonly', 1, 'admin');
    await acme.withTenant((trx) => trx.updateTable('document').set({ legal_hold: true }).where('id', '=', hold).execute());
    const op = await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: [hold, ok, viewOnly] }).expect(202);
    await run(op.body.id);
    const r = await as('alice').get(`/api/v1/operations/${op.body.id}`).expect(200);
    expect(r.body.status).toBe('partial');
    expect(r.body.items.map((i: { errorCode: string | null }) => i.errorCode)).toEqual(['LEGAL_HOLD_ACTIVE', null, 'ACL_DENIED']);
    expect((await as('alice').get(`/api/v1/documents/${ok}`).expect(200)).body.status).toBe('trashed');
    const allFailed = await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: [hold] }).expect(202);
    await run(allFailed.body.id);
    expect((await as('alice').get(`/api/v1/operations/${allFailed.body.id}`).expect(200)).body.status).toBe('failed');
    await as('vic').post('/api/v1/operations').send({ type: 'move', documentIds: [ok], targetFolderId: folders.finance }).expect(403);
  });

  it('validates the request', async () => {
    await as('alice').post('/api/v1/operations').send({ type: 'move', documentIds: [newId()] }).expect(400);
    await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: [newId()], targetFolderId: folders.archive }).expect(400);
    await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: [] }).expect(400);
    await as('alice').post('/api/v1/operations').send({ type: 'trash', documentIds: Array.from({ length: 501 }, () => newId()) }).expect(400);
    await as('alice').post('/api/v1/operations').send({ type: 'copy', documentIds: [newId()] }).expect(400);
    await as('alice').post('/api/v1/operations').send({ type: 'move', documentIds: [newId()], targetFolderId: newId() }).expect(404);
    await as('alice').get(`/api/v1/operations/${newId()}`).expect(404);
    await as('alice').get('/api/v1/operations/not-a-uuid').expect(400);
  });
});

// ---- version compare support ----

describe('metadata as of a version', () => {
  it('rebuilds the metadata a version had from the audit history', async () => {
    const tpl = (await as('admin').post('/api/v1/templates').send({ name: 'Invoice', fields: [{ label: 'Vendor', type: 'text' }, { label: 'Paid', type: 'boolean' }] }).expect(201)).body.id as string;
    const doc = await ingest(folders.finance!, 'Compare me', 2);
    await as('alice').put(`/api/v1/documents/${doc}/template`).set('If-Match', 'W/"0"').send({ templateId: tpl }).expect(200);
    await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"1"').send({ values: { vendor: 'Acme SA', paid: false } }).expect(200);
    await as('alice').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['draft'] }).expect(200);
    await new Promise((r) => setTimeout(r, 30));
    await acme.withTenant(async (trx) => {
      const v2 = newId();
      await trx.insertInto('document_version').values({ tenant_id: acme.id, id: v2, document_id: doc, version_no: 2, original_blob_sha256: SHA1, mime: 'application/pdf', size_bytes: 1, page_count: 2, source: 'checkin' }).execute();
      await trx.updateTable('document').set({ current_version_id: v2 }).where('id', '=', doc).execute();
    });
    await new Promise((r) => setTimeout(r, 30));
    await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"2"').send({ values: { vendor: 'Acme Corp', paid: true } }).expect(200);
    await as('alice').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['final', 'paid'] }).expect(200);
    const v1 = (await as('vic').get(`/api/v1/documents/${doc}/versions/1/metadata`).expect(200)).body;
    expect(v1).toMatchObject({ versionNo: 1, reconstructed: true, template: null, values: {}, tags: [] });
    const v2 = (await as('vic').get(`/api/v1/documents/${doc}/versions/2/metadata`).expect(200)).body;
    expect(v2).toMatchObject({ versionNo: 2, template: { id: tpl }, values: { vendor: 'Acme SA', paid: false } });
    expect(v2.tags.map((t: { name: string }) => t.name)).toEqual(['draft']);
    expect(v1.fieldLabels).toEqual({});
    expect(Object.keys(v2.fieldLabels).sort()).toEqual(Object.keys(v2.values).sort());
    const now = (await as('vic').get(`/api/v1/documents/${doc}/metadata`).expect(200)).body;
    expect(now.values).toMatchObject({ vendor: 'Acme Corp', paid: true });
    await as('vic').get(`/api/v1/documents/${doc}/versions/9/metadata`).expect(404);
    await as('ivan').get(`/api/v1/documents/${doc}/versions/1/metadata`).expect(404);
    await as('gina', globex).get(`/api/v1/documents/${doc}/versions/1/metadata`).expect(404);
  });
});
