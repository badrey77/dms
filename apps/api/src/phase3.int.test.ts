/**
 * Phase 3 CORE integration (Testcontainers Postgres + test issuer): restore a version as new (T3.01), recent
 * documents and "checked out by me" (T3.02), preferences (T3.03).
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { DEFAULT_PREFERENCES, newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const SHA2 = '2'.repeat(64);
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
let finance: string;
let hr: string;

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

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance', '/hr'], 'acme'],
  ['bob', 'Bob Brown', 'bob@acme.test', ['/hr'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string, adminEmail: string) =>
    createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY, adminEmail });
  acme = await mk('acme', 'admin@acme.test');
  globex = await mk('globex', 'gina@globex.example');
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values(
        [SHA1, SHA2].map((sha) => ({
          tenant_id: acme.id,
          sha256: sha,
          volume_id: VOLUME,
          storage_key: `tenants/${acme.id}/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
          size_bytes: sha === SHA1 ? 1234 : 5678,
          mime: 'application/pdf',
          scan_status: 'clean' as const,
        })),
      )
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
    SECRETS_KEY,
  });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: fakeIngest } });
  await app.init();
  port = app.get(CORE_INGEST_PORT);
  for (const [who, name, email, groups, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...groups] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  finance = await ownFolder('Finance', 'finance');
  hr = await ownFolder('HR', 'hr');
}, 180_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

/** A folder under the root with its own ACL: the group Owner, role admin Owner, ivan Viewer. */
async function ownFolder(name: string, group: string): Promise<string> {
  const id = (await as('admin').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name }).expect(201)).body.id as string;
  const [groupId, adminRole] = await acme.withTenant(async (trx) => [
    (await trx.selectFrom('group').select('id').where('name', '=', group).executeTakeFirstOrThrow()).id,
    (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id,
  ]);
  const etag = (await as('admin').get(`/api/v1/folders/${id}/acl`).expect(200)).headers.etag as string;
  await as('admin')
    .put(`/api/v1/folders/${id}/acl`)
    .set('If-Match', etag)
    .send({
      inherit: false,
      entries: [
        { principalType: 'group', principalId: groupId, rights: rightsOf('owner') },
        { principalType: 'role', principalId: adminRole, rights: rightsOf('owner') },
        { principalType: 'user', principalId: ids.ivan, rights: rightsOf('viewer') },
      ],
    })
    .expect(200);
  return id;
}

async function ingest(folderId: string, name: string, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount: 3 },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

/** v2 through the check-in path (checkout, register new_version), with SHA2. */
async function addVersion(documentId: string, by = 'alice'): Promise<void> {
  await as(by).post(`/api/v1/documents/${documentId}/checkout`).expect(200);
  await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: newId(),
      submittedBy: ids[by]!,
      target: { kind: 'document', documentId },
      original: { blobSha256: SHA2, mime: 'application/pdf', sizeBytes: 5678, originalFilename: 'v2.pdf', pageCount: 2 },
      profile: 'minimal',
    }),
  );
}

async function versionId(documentId: string, n: number): Promise<string> {
  return acme.withTenant(async (trx) => (await trx.selectFrom('document_version').select('id').where('document_id', '=', documentId).where('version_no', '=', n).executeTakeFirstOrThrow()).id);
}

const etagOf = async (documentId: string, who = 'alice') => (await as(who).get(`/api/v1/documents/${documentId}`).expect(200)).headers.etag as string;

describe('restore a version as new (T3.01)', () => {
  let doc: string;

  beforeAll(async () => {
    doc = await ingest(finance, 'ACME INV-4471');
    // v1 has 3 pages and a thumbnail rendition (what normalize would have written).
    const v1 = await versionId(doc, 1);
    await acme.withTenant(async (trx) => {
      await trx
        .insertInto('page')
        .values(
          [1, 2, 3].map((n) => ({
            tenant_id: acme.id,
            version_id: v1,
            page_no: n,
            width_pt: 595,
            height_pt: 842,
            image_blob_sha256: n === 1 ? SHA1 : null,
            // PIPE's text layer (T3.21): the page pointer to its `ocr_text` blob.
            text_blob_sha256: n === 1 ? SHA1 : null,
          })),
        )
        .execute();
      const rendition = (kind: 'thumbnail' | 'ocr_text' | 'ocr_words', params: string, contentType: string) => ({
        tenant_id: acme.id,
        id: newId(),
        version_id: v1,
        page_no: 1,
        kind,
        blob_sha256: SHA1,
        params_hash: params,
        produced_by: 'test',
        produced_by_version: '1',
        content_type: contentType,
        size_bytes: 10,
      });
      await trx
        .insertInto('rendition')
        .values([
          rendition('thumbnail', 'thumb', 'image/webp'),
          rendition('ocr_text', 'text', 'text/plain; charset=utf-8'),
          rendition('ocr_words', 'text', 'application/json'),
        ])
        .execute();
    });
    await addVersion(doc);
  });

  it('needs If-Match (428), a current ETag (412) and editContent (403 for a viewer, 404 without readMeta)', async () => {
    await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).send({}).expect(428);
    expect((await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', 'W/"0"').send({}).expect(412)).body.code).toBe('VERSION_CONFLICT');
    const etag = await etagOf(doc);
    expect((await as('ivan').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', etag).send({}).expect(403)).body.code).toBe('ACL_DENIED');
    expect((await as('bob').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', etag).send({}).expect(404)).body.code).toBe('NOT_FOUND');
    await as('alice').post(`/api/v1/documents/${doc}/versions/99/restore`).set('If-Match', etag).send({}).expect(404);
  });

  it('a checkout held by someone else → 409 DOCUMENT_LOCKED with the holder', async () => {
    await as('admin').post(`/api/v1/documents/${doc}/checkout`).expect(200);
    const r = await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', await etagOf(doc)).send({}).expect(409);
    expect(r.body).toMatchObject({ code: 'DOCUMENT_LOCKED', lock: { lockedBy: { id: ids.admin } } });
    await as('admin').delete(`/api/v1/documents/${doc}/checkout`).expect(204);
  });

  it('creates v3 = v1 (same blob, pages and renditions copied), audited, with a version_created event; Idempotency-Key replays', async () => {
    const etag = await etagOf(doc);
    const key = `restore-${newId()}`;
    const r = await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', etag).set('Idempotency-Key', key).send({}).expect(201);
    expect(r.headers.location).toBe(`/api/v1/documents/${doc}/versions/3`);
    expect(r.headers.etag).not.toBe(etag);
    expect(r.body.currentVersion).toMatchObject({
      versionNo: 3,
      source: 'restore',
      restoredFrom: 1,
      sizeBytes: 1234,
      pageCount: 3,
      originalFilename: 'ACME INV-4471.pdf',
      comment: 'Restored from v1',
      createdBy: { id: ids.alice },
    });
    const replay = await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', etag).set('Idempotency-Key', key).send({}).expect(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body.currentVersion.versionNo).toBe(3);

    const v3 = await versionId(doc, 3);
    const db3 = await acme.withTenant(async (trx) => ({
      versions: await trx.selectFrom('document_version').select(['version_no', 'original_blob_sha256', 'restored_from_version_no']).where('document_id', '=', doc).orderBy('version_no').execute(),
      pages: await trx.selectFrom('page').select(['page_no', 'image_blob_sha256', 'text_blob_sha256']).where('version_id', '=', v3).orderBy('page_no').execute(),
      renditions: await trx.selectFrom('rendition').select(['kind', 'page_no', 'blob_sha256']).where('version_id', '=', v3).orderBy('kind').execute(),
      audit: await trx.selectFrom('audit_event').select(['version_no', 'details', 'actor_id']).where('document_id', '=', doc).where('action', '=', 'document.version_restored').execute(),
      events: (await trx.selectFrom('outbox_event').select(['envelope']).where('type', '=', 'document.version_created').execute()).map((e) => e.envelope as { payload: Record<string, unknown> }),
    }));
    expect(db3.versions).toEqual([
      { version_no: 1, original_blob_sha256: SHA1, restored_from_version_no: null },
      { version_no: 2, original_blob_sha256: SHA2, restored_from_version_no: null },
      { version_no: 3, original_blob_sha256: SHA1, restored_from_version_no: 1 },
    ]);
    expect(db3.pages).toEqual([
      { page_no: 1, image_blob_sha256: SHA1, text_blob_sha256: SHA1 },
      { page_no: 2, image_blob_sha256: null, text_blob_sha256: null },
      { page_no: 3, image_blob_sha256: null, text_blob_sha256: null },
    ]);
    // Page images and PIPE's text renditions follow, so the restored version has its text at once.
    expect(db3.renditions).toEqual([
      { kind: 'ocr_text', page_no: 1, blob_sha256: SHA1 },
      { kind: 'ocr_words', page_no: 1, blob_sha256: SHA1 },
      { kind: 'thumbnail', page_no: 1, blob_sha256: SHA1 },
    ]);
    expect(db3.audit).toHaveLength(1);
    expect(db3.audit[0]).toMatchObject({ version_no: 3, actor_id: ids.alice, details: { from: 1, comment: 'Restored from v1' } });
    const restoreEvents = db3.events.filter((e) => (e.payload as { source: string }).source === 'restore');
    expect(restoreEvents).toHaveLength(1);
    expect(restoreEvents[0]!.payload).toMatchObject({ documentId: doc, versionNo: 3, source: 'restore', restoredFromVersionNo: 1, ingestJobId: null });

    const versions = await as('alice').get(`/api/v1/documents/${doc}/versions`).expect(200);
    expect(versions.body.items.map((v: { versionNo: number; restoredFrom: number | null }) => [v.versionNo, v.restoredFrom])).toEqual([
      [3, 1],
      [2, null],
      [1, null],
    ]);
    const activity = await as('alice').get(`/api/v1/documents/${doc}/activity`).expect(200);
    expect(activity.body.items[0]).toMatchObject({ action: 'document.version_restored', versionNo: 3, details: { from: 1 } });
  });

  it('the caller’s own checkout is kept; a comment is stored', async () => {
    await as('alice').post(`/api/v1/documents/${doc}/checkout`).expect(200);
    const r = await as('alice')
      .post(`/api/v1/documents/${doc}/versions/2/restore`)
      .set('If-Match', await etagOf(doc))
      .send({ comment: 'back to the corrected total' })
      .expect(201);
    expect(r.body.currentVersion).toMatchObject({ versionNo: 4, restoredFrom: 2, sizeBytes: 5678, comment: 'back to the corrected total' });
    expect(r.body.lock).toMatchObject({ lockedBy: { id: ids.alice } });
    await as('alice').delete(`/api/v1/documents/${doc}/checkout`).expect(204);
  });

  it('works without a request body', async () => {
    const r = await as('alice').post(`/api/v1/documents/${doc}/versions/1/restore`).set('If-Match', await etagOf(doc)).expect(201);
    expect(r.body.currentVersion).toMatchObject({ versionNo: 5, restoredFrom: 1 });
  });

  it('a trashed document cannot be restored to a version', async () => {
    const d = await ingest(finance, 'to-trash');
    await as('alice').delete(`/api/v1/documents/${d}`).set('If-Match', await etagOf(d)).expect(200);
    const r = await as('alice').post(`/api/v1/documents/${d}/versions/1/restore`).set('If-Match', await etagOf(d)).send({});
    expect([403, 409]).toContain(r.status);
  });
});

describe('recent documents and checked out by me (T3.02)', () => {
  let a: string;
  let b: string;
  let c: string;

  beforeAll(async () => {
    a = await ingest(finance, 'Recent A');
    b = await ingest(finance, 'Recent B');
    c = await ingest(hr, 'Recent C');
  });

  // An inline read is a view. Since PIPE T3.23 the API streams it (no 302); a range past the end answers 416 without
  // touching object storage (these documents have no stored bytes) and is still audited as a view.
  const view = (who: string, d: string) =>
    as(who).get(`/api/v1/documents/${d}/content?disposition=inline`).set('Range', 'bytes=999999-').expect(416);
  const recent = async (who: string, q = '') => (await as(who).get(`/api/v1/me/recent-documents${q}`).expect(200)).body as { items: { id: string; lastViewedAt: string; lastVersionNo: number | null; folderPath: string; rights: string[] }[]; nextCursor: string | null };

  it('lists the documents the caller viewed or downloaded, newest first, with list fields', async () => {
    await view('alice', a);
    await new Promise((r) => setTimeout(r, 20));
    await view('alice', c);
    await new Promise((r) => setTimeout(r, 20));
    await as('alice').get(`/api/v1/documents/${b}/content?disposition=attachment`).expect(302);
    const r = await recent('alice');
    expect(r.items.map((i) => i.id)).toEqual([b, c, a]);
    expect(r.items[0]).toMatchObject({ kind: 'document', name: 'Recent B', folderPath: '/Acme Corp/Finance', lastVersionNo: 1 });
    expect(r.items[0]!.rights).toContain('editContent');
    expect((await recent('bob')).items).toEqual([]);
  });

  it('is cursor paginated and validates limit', async () => {
    const p1 = await recent('alice', '?limit=2');
    expect(p1.items.map((i) => i.id)).toEqual([b, c]);
    const p2 = await recent('alice', `?limit=2&cursor=${p1.nextCursor}`);
    expect(p2.items.map((i) => i.id)).toEqual([a]);
    expect(p2.nextCursor).toBeNull();
    await as('alice').get('/api/v1/me/recent-documents?limit=51').expect(400);
  });

  it('is filtered by current rights and leaves trashed documents out', async () => {
    await view('ivan', a);
    expect((await recent('ivan')).items.map((i) => i.id)).toEqual([a]);
    // ivan loses his access to the Finance folder: the row stays, the list hides it.
    const etag = (await as('admin').get(`/api/v1/folders/${finance}/acl`).expect(200)).headers.etag as string;
    const acl = (await as('admin').get(`/api/v1/folders/${finance}/acl`).expect(200)).body as { entries: { principal: { type: string; id: string | null }; rights: string[] }[] };
    const entries = acl.entries
      .filter((e) => e.principal.id !== ids.ivan)
      .map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
    await as('admin').put(`/api/v1/folders/${finance}/acl`).set('If-Match', etag).send({ inherit: false, entries }).expect(200);
    expect((await recent('ivan')).items).toEqual([]);
    await as('alice').delete(`/api/v1/documents/${c}`).set('If-Match', await etagOf(c)).expect(200);
    expect((await recent('alice')).items.map((i) => i.id)).toEqual([b, a]);
  });

  it('is per tenant (RLS): another tenant’s user sees nothing', async () => {
    expect((await as('gina', globex).get('/api/v1/me/recent-documents').expect(200)).body.items).toEqual([]);
  });

  it('GET /documents?checkedOutBy=me lists my checkouts only', async () => {
    await as('alice').post(`/api/v1/documents/${a}/checkout`).expect(200);
    await as('admin').post(`/api/v1/documents/${b}/checkout`).expect(200);
    const mine = await as('alice').get('/api/v1/documents?checkedOutBy=me').expect(200);
    expect(mine.body.items.map((i: { id: string }) => i.id)).toEqual([a]);
    expect(mine.body.items[0].lock).toMatchObject({ lockedBy: { id: ids.alice } });
    const admins = await as('admin').get('/api/v1/documents?checkedOutBy=me').expect(200);
    expect(admins.body.items.map((i: { id: string }) => i.id)).toEqual([b]);
    await as('alice').delete(`/api/v1/documents/${a}/checkout`).expect(204);
    await as('admin').delete(`/api/v1/documents/${b}/checkout`).expect(204);
  });
});

describe('preferences (T3.03)', () => {
  it('defaults: GET /me/preferences (ETag W/"0") and /me.preferences', async () => {
    const r = await as('bob').get('/api/v1/me/preferences').expect(200);
    expect(r.body).toEqual(DEFAULT_PREFERENCES);
    expect(r.headers.etag).toBe('W/"0"');
    expect((await as('bob').get('/api/v1/me').expect(200)).body.preferences).toEqual(DEFAULT_PREFERENCES);
  });

  it('PATCH merges, persists, bumps the ETag, is audited; /me reflects it', async () => {
    const r = await as('bob').patch('/api/v1/me/preferences').send({ density: 'compact' }).expect(200);
    expect(r.body).toEqual({ ...DEFAULT_PREFERENCES, density: 'compact' });
    expect(r.headers.etag).toBe('W/"1"');
    const r2 = await as('bob').patch('/api/v1/me/preferences').set('If-Match', 'W/"1"').send({ viewer: { defaultMode: 'both' }, language: 'fr' }).expect(200);
    expect(r2.body).toMatchObject({ density: 'compact', language: 'fr', viewer: { defaultMode: 'both', thumbnails: true, zoom: 'fit-width' } });
    expect((await as('bob').get('/api/v1/me').expect(200)).body.preferences).toEqual(r2.body);
    expect((await as('alice').get('/api/v1/me/preferences').expect(200)).body).toEqual(DEFAULT_PREFERENCES);
    const audit = await acme.withTenant((trx) =>
      trx.selectFrom('audit_event').select(['details', 'actor_id']).where('action', '=', 'user.preferences_updated').where('actor_id', '=', ids.bob!).orderBy('occurred_at').execute(),
    );
    expect(audit.map((x) => (x.details as { keys: string[] }).keys)).toEqual([['density'], ['language', 'viewer']]);
  });

  it('stale If-Match → 412; invalid values and unknown keys → 400', async () => {
    expect((await as('bob').patch('/api/v1/me/preferences').set('If-Match', 'W/"1"').send({ theme: 'dark' }).expect(412)).body.code).toBe('VERSION_CONFLICT');
    await as('bob').patch('/api/v1/me/preferences').send({ density: 'huge' }).expect(400);
    await as('bob').patch('/api/v1/me/preferences').send({ fontSize: 12 }).expect(400);
    await as('bob').patch('/api/v1/me/preferences').send({ viewer: { colour: 'red' } }).expect(400);
  });

  it('null resets a key to its default; browse.columns can be set and cleared', async () => {
    const r = await as('bob').patch('/api/v1/me/preferences').send({ density: null, browse: { columns: ['name', 'updatedAt'] } }).expect(200);
    expect(r.body).toMatchObject({ density: 'comfortable', browse: { view: 'table', columns: ['name', 'updatedAt'] } });
    const r2 = await as('bob').patch('/api/v1/me/preferences').send({ browse: { columns: null }, language: null }).expect(200);
    expect(r2.body).toMatchObject({ browse: { columns: null }, language: null, viewer: { defaultMode: 'both' } });
  });
});
