/**
 * Phase 1 CORE integration (Testcontainers Postgres + test issuer): authorization v0 (T1.02), audit (T1.03),
 * outbox (T1.04), folders (T1.05), documents + lifecycle + CoreIngestPort (T1.06), read API and children
 * (T1.07), Idempotency-Key (T1.08), versions and checkout / check-in (T1.09).
 * PIPE's pipeline is simulated by calling CORE_INGEST_PORT in a tenant transaction, as the stages do.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { CORE_INGEST_PORT, type CoreIngestPort, type IngestSubmissionPort, type SubmitCheckinInput } from '@dms/core';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const SHA2 = '2'.repeat(64);

const submitted: SubmitCheckinInput[] = [];
const fakeIngest: IngestSubmissionPort = {
  async submitCheckin(_trx, input) {
    submitted.push(input);
    return { ingestJobId: newId() };
  },
};

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port: CoreIngestPort;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

const http = () => request(app.getHttpServer());
const host = (t: TestTenant) => `${t.domain}:8080`;
const as = (who: string, t: TestTenant = acme) => ({
  get: (url: string) => http().get(url).set('Host', host(t)).set('Authorization', `Bearer ${tokens[who]}`),
  post: (url: string) => http().post(url).set('Host', host(t)).set('Authorization', `Bearer ${tokens[who]}`),
  patch: (url: string) => http().patch(url).set('Host', host(t)).set('Authorization', `Bearer ${tokens[who]}`),
  delete: (url: string) => http().delete(url).set('Host', host(t)).set('Authorization', `Bearer ${tokens[who]}`),
});

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string) =>
    createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY });
  acme = await mk('acme');
  globex = await mk('globex');
  // The originals registered below (document_version.original_blob_sha256 → file_blob, PIPE's FK).
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values(
        [SHA1, SHA2].map((sha) => ({
          tenant_id: acme.id,
          sha256: sha,
          volume_id: '00000000-0000-7000-8000-00000000f002',
          storage_key: `tenants/${acme.id}/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
          size_bytes: 1234,
          mime: 'application/pdf',
          scan_status: 'clean',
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
  for (const [who, name, t] of [
    ['alice', 'Alice Martin', acme],
    ['bob', 'Bob Brown', acme],
    ['gina', 'Gina Globex', globex],
  ] as const) {
    tokens[who] = await issuer.accessToken(`t-${t.slug}`, { subject: `${who}-sub`, name, email: `${who}@test` });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  // Phase 2 root ACL is "everyone: Viewer, admin: Owner": these Phase 1 scenarios need alice and bob to edit.
  await acme.grantOnRoot({ type: 'user', id: ids.alice! }, 8191);
  await acme.grantOnRoot({ type: 'user', id: ids.bob! }, 8191);
  await globex.grantOnRoot({ type: 'user', id: ids.gina! }, 8191);
});

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

/** What the pipeline does for a new upload: register (captured, v1), normalize start (processing), file (active). */
async function ingestNewDocument(folderId: string, name: string, opts: { file?: boolean; by?: string } = {}) {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[opts.by ?? 'alice']!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: name, pageCount: null },
      profile: 'minimal',
    }),
  );
  if (opts.file !== false) {
    await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
    await acme.withTenant((trx) => port.recordPageCount!(trx, { documentId: reg.documentId, versionId: reg.versionId, pageCount: 3 }));
    await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  }
  return { jobId, ...reg };
}

describe('folders (T1.05)', () => {
  let finance: string;

  it('creates a folder with rights, ETag and Location; audits it and emits folder.created', async () => {
    const r = await as('alice').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: ' Finance ' }).expect(201);
    finance = r.body.id;
    expect(r.body).toMatchObject({ name: 'Finance', parentId: acme.rootFolderId, path: `/${acme.name}/Finance`, rowVersion: 0 });
    expect(r.body.rights).toEqual(expect.arrayContaining(['readMeta', 'create', 'editMeta', 'manageAcl']));
    expect(r.headers.etag).toBe('W/"0"');
    expect(r.headers.location).toBe(`/api/v1/folders/${finance}`);
    const { audit, outbox } = await acme.withTenant(async (trx) => ({
      audit: await trx.selectFrom('audit_event').select(['action', 'actor_id']).where('resource_id', '=', finance).execute(),
      outbox: await trx.selectFrom('outbox_event').select(['type', 'envelope']).where('aggregate_id', '=', finance).execute(),
    }));
    expect(audit).toEqual([{ action: 'folder.created', actor_id: ids.alice }]);
    expect(outbox.map((o) => o.type)).toEqual(['folder.created']);
    expect(outbox[0]!.envelope).toMatchObject({ tenantId: acme.id, actor: { type: 'user', id: ids.alice }, payload: { folderId: finance, name: 'Finance' } });
  });

  it('rejects a duplicate name (case-insensitive) with 409 NAME_CONFLICT', async () => {
    const r = await as('bob').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'FINANCE' }).expect(409);
    expect(r.body.code).toBe('NAME_CONFLICT');
  });

  it('renames with If-Match: 428 without, 412 when stale, 200 + new ETag; emits folder.renamed', async () => {
    expect((await as('alice').patch(`/api/v1/folders/${finance}`).send({ name: 'Fin' }).expect(428)).body.code).toBe('PRECONDITION_REQUIRED');
    expect((await as('alice').patch(`/api/v1/folders/${finance}`).set('If-Match', 'W/"7"').send({ name: 'Fin' }).expect(412)).body.code).toBe(
      'VERSION_CONFLICT',
    );
    const r = await as('alice').patch(`/api/v1/folders/${finance}`).set('If-Match', 'W/"0"').send({ name: 'Finance Dept' }).expect(200);
    expect(r.body).toMatchObject({ name: 'Finance Dept', rowVersion: 1 });
    expect(r.headers.etag).toBe('W/"1"');
    const g = await as('alice').get(`/api/v1/folders/${finance}`).expect(200);
    expect(g.headers.etag).toBe('W/"1"');
    expect(g.body.ancestors[0].rights.length).toBe(13);
  });

  it('JSON GETs are no-store and never 304 on a version-only ETag (a reseeded root has the same W/"n")', async () => {
    const r = await as('alice').get('/api/v1/folders/root').set('If-None-Match', 'W/"0", W/"1", W/"2"').expect(200);
    expect(r.body.id).toBe(acme.rootFolderId);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('a folder of another tenant is 404 for create and rename', async () => {
    await as('gina', globex).post('/api/v1/folders').send({ parentId: finance, name: 'x' }).expect(404);
    await as('gina', globex).patch(`/api/v1/folders/${finance}`).set('If-Match', 'W/"1"').send({ name: 'x' }).expect(404);
  });
});

describe('authorization v0 (T1.02)', () => {
  it('404 without READ_META, 403 ACL_DENIED with READ_META but not the needed right; denials are audited', async () => {
    const { secret, readOnly } = await acme.withTenant(async (trx) => {
      const root = await trx.selectFrom('folder').select(['path']).where('id', '=', acme.rootFolderId).executeTakeFirstOrThrow();
      const mk = async (name: string, mask: number | null) => {
        const aclId = newId();
        const id = newId();
        await trx.insertInto('acl').values({ tenant_id: acme.id, id: aclId, name: null }).execute();
        if (mask !== null) {
          await trx.insertInto('acl_entry').values({ tenant_id: acme.id, id: newId(), acl_id: aclId, principal_type: 'everyone', principal_id: null, allow_mask: mask }).execute();
        }
        await trx
          .insertInto('folder')
          .values({ tenant_id: acme.id, id, parent_id: acme.rootFolderId, name, path: `${root.path}.${id.replaceAll('-', '')}`, acl_id: aclId, acl_inherited: false })
          .execute();
        return id;
      };
      return { secret: await mk('Secret', null), readOnly: await mk('Read only', 1) };
    });
    await as('alice').get(`/api/v1/folders/${secret}`).expect(404);
    await as('alice').get(`/api/v1/folders/${secret}/children`).expect(404);
    await as('alice').get(`/api/v1/folders/${readOnly}`).expect(200);
    expect((await as('alice').post('/api/v1/folders').send({ parentId: readOnly, name: 'x' }).expect(403)).body.code).toBe('ACL_DENIED');
    const children = await as('alice').get(`/api/v1/folders/${acme.rootFolderId}/children`).expect(200);
    const names = children.body.items.map((i: { name: string }) => i.name);
    expect(names).toContain('Read only');
    expect(names).not.toContain('Secret');
    expect(children.body.items.find((i: { name: string }) => i.name === 'Read only').rights).toEqual(['readMeta']);
    const denied = await acme.withTenant((trx) =>
      trx.selectFrom('audit_event').select(['action', 'outcome']).where('outcome', '=', 'denied').where('resource_id', 'in', [secret, readOnly]).execute(),
    );
    expect(denied).toEqual(expect.arrayContaining([{ action: 'folder.access_denied', outcome: 'denied' }]));
    expect(denied.length).toBeGreaterThanOrEqual(3);
  });
});

describe('documents, lifecycle and CoreIngestPort (T1.06, T1.07)', () => {
  let folder: string;
  let docId: string;

  beforeAll(async () => {
    folder = (await as('alice').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Invoices 2026' }).expect(201)).body.id;
  });

  it('registerFromIngest creates a captured document with v1, visible only to its uploader while in capture', async () => {
    const reg = await ingestNewDocument(folder, 'invoice-acme.pdf', { file: false });
    docId = reg.documentId;
    expect(reg).toMatchObject({ versionNo: 1, created: true });
    const mine = await as('alice').get(`/api/v1/folders/${folder}/children`).expect(200);
    expect(mine.body.items).toEqual([
      expect.objectContaining({ kind: 'document', id: docId, name: 'invoice-acme.pdf', status: 'captured', currentVersionNo: 1, mime: 'application/pdf', lock: null }),
    ]);
    const theirs = await as('bob').get(`/api/v1/folders/${folder}/children`).expect(200);
    expect(theirs.body.items).toEqual([]);
    await as('bob').get(`/api/v1/documents/${docId}`).expect(404);
  });

  it('register is idempotent on the job id, also under concurrent replay', async () => {
    const jobId = newId();
    const input = {
      ingestJobId: jobId,
      submittedBy: ids.alice!,
      target: { kind: 'folder' as const, folderId: folder, name: 'race.pdf' },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1, originalFilename: 'race.pdf', pageCount: 1 },
      profile: 'minimal',
    };
    const results = await Promise.all([1, 2, 3].map(() => acme.withTenant((trx) => port.registerFromIngest(trx, input))));
    expect(new Set(results.map((r) => r.documentId)).size).toBe(1);
    expect(results.filter((r) => r.created).length).toBe(1);
    const again = await acme.withTenant((trx) => port.registerFromIngest(trx, input));
    expect(again).toMatchObject({ documentId: results[0]!.documentId, created: false });
    const count = await acme.withTenant((trx) => trx.selectFrom('document').select((eb) => eb.fn.countAll<string>().as('n')).where('ingest_job_id', '=', jobId).executeTakeFirstOrThrow());
    expect(Number(count.n)).toBe(1);
  });

  it('requestTransition → processing (stage), fileFromIngest → filed → active; replays are no-ops', async () => {
    const job = (await acme.withTenant((trx) => trx.selectFrom('document').select('ingest_job_id').where('id', '=', docId).executeTakeFirstOrThrow())).ingest_job_id!;
    await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: job, documentId: docId, to: 'processing', stage: 'normalize' }));
    const p = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
    expect(p.body).toMatchObject({ status: 'processing', processingStage: 'normalize' });
    await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: job, documentId: docId, to: 'processing', stage: 'normalize' }));
    await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: job, documentId: docId }));
    await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: job, documentId: docId }));
    await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: job, documentId: docId, to: 'processing', stage: 'late' }));
    const d = await as('bob').get(`/api/v1/documents/${docId}`).expect(200);
    expect(d.body).toMatchObject({ status: 'active', processingStage: null, lock: null, legalHold: false, createdBy: { displayName: 'Alice Martin' } });
    expect(d.body.currentVersion).toMatchObject({ versionNo: 1, source: 'ingest', mime: 'application/pdf', sizeBytes: 1234, createdBy: { id: ids.alice } });
    expect(d.body.rights).toHaveLength(13);
    expect(d.headers.etag).toBe(`W/"${d.body.rowVersion}"`);
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('type').where('document_id', '=', docId).orderBy('seq').execute());
    expect(events.map((e) => e.type)).toEqual(['document.captured', 'document.processing_started', 'document.filed', 'document.activated']);
  });

  it('a pipeline failure moves a new document to failed with the reason', async () => {
    const reg = await ingestNewDocument(folder, 'bad.pdf', { file: false });
    await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: reg.jobId, documentId: reg.documentId, to: 'failed', reason: 'UNSUPPORTED_TYPE' }));
    const d = await as('alice').get(`/api/v1/documents/${reg.documentId}`).expect(200);
    expect(d.body).toMatchObject({ status: 'failed', failureReason: 'UNSUPPORTED_TYPE' });
    expect(d.body.rights).not.toContain('readContent');
    await expect(acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: reg.jobId, documentId: reg.documentId }))).rejects.toThrow(/failed document/);
  });

  it('PATCH rename: 428 / 412 / 200 and document.renamed', async () => {
    const d = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
    await as('alice').patch(`/api/v1/documents/${docId}`).send({ name: 'x' }).expect(428);
    await as('alice').patch(`/api/v1/documents/${docId}`).set('If-Match', 'W/"999"').send({ name: 'x' }).expect(412);
    const r = await as('alice').patch(`/api/v1/documents/${docId}`).set('If-Match', d.headers.etag as string).send({ name: 'ACME INV-4471' }).expect(200);
    expect(r.body).toMatchObject({ name: 'ACME INV-4471', rowVersion: d.body.rowVersion + 1 });
    // bob's stale ETag now fails ("This item changed, reload?")
    await as('bob').patch(`/api/v1/documents/${docId}`).set('If-Match', d.headers.etag as string).send({ name: 'other' }).expect(412);
  });

  it('another tenant never sees the document', async () => {
    await as('gina', globex).get(`/api/v1/documents/${docId}`).expect(404);
    await as('gina', globex).get(`/api/v1/documents/${docId}/versions`).expect(404);
    await as('gina', globex).get(`/api/v1/documents/${docId}/activity`).expect(404);
  });

  describe('checkout / check-in / versions (T1.09)', () => {
    it('two parallel checkouts: one 200, one 409 DOCUMENT_LOCKED with the holder', async () => {
      const [a, b] = await Promise.all([as('alice').post(`/api/v1/documents/${docId}/checkout`), as('bob').post(`/api/v1/documents/${docId}/checkout`)]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body.code).toBe('DOCUMENT_LOCKED');
      expect(loser.body.lock.lockedBy.displayName).toMatch(/Alice Martin|Bob Brown/);
      // make sure alice holds it for the rest of the scenario
      const holder = a.status === 200 ? 'alice' : 'bob';
      if (holder === 'bob') {
        await as('bob').delete(`/api/v1/documents/${docId}/checkout`).expect(204);
        await as('alice').post(`/api/v1/documents/${docId}/checkout`).expect(200);
      }
    });

    it('the holder re-checking out is idempotent; others see the lock and lose EDIT_CONTENT', async () => {
      const again = await as('alice').post(`/api/v1/documents/${docId}/checkout`).expect(200);
      expect(again.body.lockedBy).toMatchObject({ id: ids.alice, displayName: 'Alice Martin' });
      const bob = await as('bob').get(`/api/v1/documents/${docId}`).expect(200);
      expect(bob.body.lock.lockedBy.displayName).toBe('Alice Martin');
      expect(bob.body.rights).not.toContain('editContent');
      const children = await as('bob').get(`/api/v1/folders/${folder}/children`).expect(200);
      expect(children.body.items.find((i: { id: string }) => i.id === docId).lock.lockedBy.displayName).toBe('Alice Martin');
    });

    it('bob cannot cancel without force (409); check-in by a non-holder is 409', async () => {
      expect((await as('bob').delete(`/api/v1/documents/${docId}/checkout`).expect(409)).body.code).toBe('DOCUMENT_LOCKED');
      const d = await as('bob').get(`/api/v1/documents/${docId}`).expect(200);
      const r = await as('bob').post(`/api/v1/documents/${docId}/checkin`).set('Idempotency-Key', 'bob-1').set('If-Match', d.headers.etag as string).send({}).expect(409);
      expect(r.body.code).toBe('DOCUMENT_LOCKED');
    });

    it('check-in requires an Idempotency-Key; with an upload → 202 + Location, replay returns the same job', async () => {
      const d = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
      const url = `/api/v1/documents/${docId}/checkin`;
      expect((await as('alice').post(url).set('If-Match', d.headers.etag as string).send({ uploadId: newId() }).expect(400)).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      const uploadId = newId();
      const first = await as('alice').post(url).set('Idempotency-Key', 'ci-1').set('If-Match', d.headers.etag as string).send({ uploadId, comment: 'corrected total' }).expect(202);
      expect(first.headers.location).toBe(`/api/v1/ingest/${first.body.ingestJobId}`);
      expect(submitted.at(-1)).toMatchObject({ documentId: docId, uploadId, comment: 'corrected total', submittedBy: ids.alice, idempotencyKey: 'ci-1' });
      const replay = await as('alice').post(url).set('Idempotency-Key', 'ci-1').set('If-Match', d.headers.etag as string).send({ uploadId, comment: 'corrected total' }).expect(202);
      expect(replay.body).toEqual(first.body);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.headers.location).toBe(first.headers.location);
      expect(submitted.filter((s) => s.idempotencyKey === 'ci-1')).toHaveLength(1);
      const reused = await as('alice').post(url).set('Idempotency-Key', 'ci-1').set('If-Match', d.headers.etag as string).send({ uploadId: newId() }).expect(422);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      // The pipeline's register stage (new_version profile) creates v2 and releases the lock.
      const job = first.body.ingestJobId as string;
      const v2 = await acme.withTenant((trx) =>
        port.registerFromIngest(trx, {
          ingestJobId: job,
          submittedBy: ids.alice!,
          target: { kind: 'document', documentId: docId },
          original: { blobSha256: SHA2, mime: 'application/pdf', sizeBytes: 999, originalFilename: 'invoice-acme-v2.pdf', pageCount: 3 },
          comment: 'corrected total',
          profile: 'new_version',
        }),
      );
      expect(v2).toMatchObject({ versionNo: 2, created: true });
      await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: job, documentId: docId, to: 'processing', stage: 'normalize' }));
      const during = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
      expect(during.body).toMatchObject({ status: 'active', processingStage: 'normalize' });
      await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: job, documentId: docId }));
      const after = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
      expect(after.body).toMatchObject({ status: 'active', processingStage: null, lock: null, currentVersion: { versionNo: 2, comment: 'corrected total', source: 'checkin' } });
    });

    it('lists versions newest first (paged) and reads one', async () => {
      const p1 = await as('bob').get(`/api/v1/documents/${docId}/versions?limit=1`).expect(200);
      expect(p1.body.items.map((v: { versionNo: number }) => v.versionNo)).toEqual([2]);
      const p2 = await as('bob').get(`/api/v1/documents/${docId}/versions?limit=1&cursor=${p1.body.nextCursor}`).expect(200);
      expect(p2.body).toMatchObject({ items: [{ versionNo: 1, source: 'ingest' }], nextCursor: null });
      const v1 = await as('bob').get(`/api/v1/documents/${docId}/versions/1`).expect(200);
      expect(v1.body).toMatchObject({ versionNo: 1, createdBy: { displayName: 'Alice Martin' } });
      await as('bob').get(`/api/v1/documents/${docId}/versions/9`).expect(404);
    });

    it('check-in without a file releases the lock (200 Document); force-unlock needs force=true', async () => {
      await as('alice').post(`/api/v1/documents/${docId}/checkout`).expect(200);
      const d = await as('alice').get(`/api/v1/documents/${docId}`).expect(200);
      const r = await as('alice').post(`/api/v1/documents/${docId}/checkin`).set('Idempotency-Key', 'ci-2').set('If-Match', d.headers.etag as string).send({}).expect(200);
      expect(r.body).toMatchObject({ id: docId, lock: null });
      await as('bob').post(`/api/v1/documents/${docId}/checkout`).expect(200);
      await as('alice').delete(`/api/v1/documents/${docId}/checkout?force=true`).expect(204);
      expect((await as('alice').get(`/api/v1/documents/${docId}`).expect(200)).body.lock).toBeNull();
      await as('alice').delete(`/api/v1/documents/${docId}/checkout`).expect(204); // no lock: no-op
    });

    it('activity: newest first, actors resolved, lifecycle bookkeeping hidden, paged', async () => {
      const r = await as('bob').get(`/api/v1/documents/${docId}/activity?limit=50`).expect(200);
      const actions = r.body.items.map((i: { action: string }) => i.action);
      expect(actions).toEqual([
        'document.lock_forced',
        'document.checked_out',
        'document.checked_in',
        'document.checked_out',
        'document.checked_in',
        'document.checked_out',
        'document.renamed',
        'document.created',
      ]);
      const created = r.body.items.at(-1);
      expect(created).toMatchObject({ actor: { displayName: 'Alice Martin' }, versionNo: 1, details: { name: 'invoice-acme.pdf', filename: 'invoice-acme.pdf' } });
      const checkedIn = r.body.items.find(
        (i: { action: string; versionNo: number; details: { released?: boolean } }) => i.action === 'document.checked_in' && i.versionNo === 2 && !i.details.released,
      );
      expect(checkedIn.details).toEqual({ comment: 'corrected total', filename: 'invoice-acme-v2.pdf' });
      const p1 = await as('bob').get(`/api/v1/documents/${docId}/activity?limit=3`).expect(200);
      const p2 = await as('bob').get(`/api/v1/documents/${docId}/activity?limit=3&cursor=${p1.body.nextCursor}`).expect(200);
      expect([...p1.body.items, ...p2.body.items].map((i: { id: string }) => i.id)).toEqual(r.body.items.slice(0, 6).map((i: { id: string }) => i.id));
    });
  });

  it('children: folders then documents, keyset-paginated across both kinds', async () => {
    const parent = (await as('alice').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Mixed' }).expect(201)).body.id;
    for (const n of ['b-folder', 'a-folder']) await as('alice').post('/api/v1/folders').send({ parentId: parent, name: n }).expect(201);
    for (const n of ['z.pdf', 'm.pdf', 'c.pdf']) await ingestNewDocument(parent, n);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/api/v1/folders/${parent}/children?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await as('bob').get(url).expect(200);
      seen.push(...page.body.items.map((i: { kind: string; name: string }) => `${i.kind}:${i.name}`));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['folder:a-folder', 'folder:b-folder', 'document:c.pdf', 'document:m.pdf', 'document:z.pdf']);
  });
});

describe('content access for PIPE (DocumentAccessService)', () => {
  it('resolves versions and audits views with dedupe', async () => {
    const { DocumentAccessService, RequestContext } = await import('@dms/core');
    const access = app.get(DocumentAccessService);
    const ctx = app.get(RequestContext);
    const folderId = (await as('alice').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Views' }).expect(201)).body.id;
    const doc = await ingestNewDocument(folderId, 'v.pdf');
    const tenant = { id: acme.id, slug: acme.slug, name: acme.name, status: 'active' as const } as Parameters<typeof ctx.runForTenant>[0];
    const principal = { tenantId: acme.id, userId: ids.bob!, displayName: 'Bob Brown', email: null, via: 'bearer' as const, groupIds: [], roleIds: [], permissions: [] };
    await ctx.runForTenant(
      tenant,
      async () => {
        const a = await access.load(doc.documentId, 'readContent', { version: 1 });
        expect(a.version).toMatchObject({ versionNo: 1, originalBlobSha256: SHA1, pageCount: 3 });
        expect(await access.recordView(a, { page: 1 })).toBe(true);
        expect(await access.recordView(a, { page: 2 })).toBe(false);
        await access.recordDownload(a);
        await expect(access.load(doc.documentId, 'readContent', { version: 5 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      },
      principal,
    );
    const rows = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('document_id', '=', doc.documentId).where('actor_id', '=', ids.bob!).execute());
    expect(rows.map((r) => r.action).sort()).toEqual(['document.downloaded', 'document.viewed']);
  });
});
