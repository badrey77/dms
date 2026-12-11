/**
 * PIPE end to end (T1.20-T1.28) on Testcontainers Postgres with the real API, the real orchestrator and stage
 * handlers, and fakes for what lives outside this process: a memory blob store, the memory job queue (drained
 * by the test as the worker would), a fake imaging sidecar and a fake ClamAV. CORE is real, behind a recording
 * spy (CoreIngestPort, access, audit, events).
 *
 * Covers: presigned and multipart ingest, stage chaining, replay (Idempotency-Key), duplicate deliveries,
 * a worker killed mid-stage, retryable sidecar failures, EICAR, a mislabelled file, a zip bomb, a pixel bomb,
 * on-demand page rendering, ETag/304, the 302 to the original, and tenant isolation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import type {
  EventEnvelope,
  InspectResponse,
  StageName,
  RenderRequest,
  RenderResponse,
  ToPdfRequest,
  ToPdfResponse,
} from '@dms/contracts';
import {
  AppError,
  AuditService,
  CoreIngestService,
  CorePipeAccessAdapter,
  CorePipeAuditAdapter,
  CorePipeEventsAdapter,
  DocumentAccessService,
  PrincipalDirectory,
  FolderAccess,
  ImagingError,
  INGEST_DLQ,
  INGEST_SUBMISSION_PORT,
  type IngestSubmissionPort,
  PIPE_QUEUES,
  PipelineOrchestrator,
  STAGE_QUEUES,
  type ContentRight,
  type ContentVersionRef,
  type CoreIngestPort,
  type ImagingPort,
  type MalwareScanner,
  type PipeAccessPort,
  type PipeAuditEntry,
  type PipeAuditPort,
  type PipeEventsPort,
  type RecordPageCountInput,
  type RegisterFromIngestInput,
  type RequestTransitionInput,
} from '@dms/core';
import type { Tx } from '@dms/db';
import { createLogger } from '@dms/observability';
import { MemoryJobQueue, type MemoryJob, type ReceivedJob } from '@dms/queue';
import { MemoryBlobStore, type TenantKey } from '@dms/storage';
import {
  TestIssuer,
  createTestDatabase,
  createTestTenant,
  stopTestDatabases,
  type TestDatabase,
  type TestTenant,
} from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const CORPUS = new URL('../../../services/imaging/tests/corpus/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, CORPUS));
// Assembled at runtime so the repository never contains the signature itself.
const EICAR = Buffer.from(
  ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''),
);

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------------------------------------- fakes

class FakeScanner implements MalwareScanner {
  scans = 0;
  async version() {
    return 'FakeClamAV 1.0/1';
  }
  async scan(chunks: AsyncIterable<Uint8Array>) {
    this.scans++;
    const parts: Buffer[] = [];
    for await (const c of chunks) parts.push(Buffer.from(c));
    const all = Buffer.concat(parts);
    return all.includes(EICAR)
      ? { infected: true, signature: 'Eicar-Test-Signature' }
      : { infected: false };
  }
}

/** Writes content-addressed fake WebP/PDF outputs into the blob store, like the sidecar does in S3. */
class FakeImaging implements ImagingPort {
  calls = { inspect: 0, render: 0, toPdf: 0 };
  failNext: { op: 'inspect' | 'render'; error: Error } | undefined;
  constructor(private readonly store: MemoryBlobStore) {}

  private async source(req: { source: { bucket: string; key: string } }) {
    const res = await this.store.get({
      bucket: req.source.bucket,
      key: req.source.key as TenantKey,
    });
    const parts: Buffer[] = [];
    for await (const c of res.body) parts.push(Buffer.from(c as Uint8Array));
    return Buffer.concat(parts);
  }
  private failIf(op: 'inspect' | 'render') {
    if (this.failNext?.op === op) {
      const e = this.failNext.error;
      this.failNext = undefined;
      throw e;
    }
  }
  private pagesOf(bytes: Buffer): number {
    const m = /PAGES=(\d+)/.exec(bytes.toString('latin1'));
    return m ? Number(m[1]) : 2;
  }
  private async put(bucket: string, prefix: string, data: Buffer, contentType: string) {
    const h = sha(data);
    const key = `${prefix}/sha256/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}` as TenantKey;
    await this.store.put({ bucket, key }, data, { contentType, contentLength: data.length });
    return { key, sha256: h, bytes: data.length };
  }

  async inspect(req: { source: { bucket: string; key: string } }): Promise<InspectResponse> {
    this.calls.inspect++;
    this.failIf('inspect');
    const n = this.pagesOf(await this.source(req));
    return {
      format: 'pdf',
      pageCount: n,
      pages: Array.from({ length: n }, (_, i) => ({ pageNo: i + 1, widthPt: 595, heightPt: 842 })),
      engine: { name: 'fake', version: '1' },
    } as InspectResponse;
  }
  async render(req: RenderRequest): Promise<RenderResponse> {
    this.calls.render++;
    this.failIf('render');
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const pages = [];
    for (const p of req.pages ?? Array.from({ length: n }, (_, i) => i + 1)) {
      const out = await this.put(
        req.output.bucket,
        req.output.keyPrefix,
        Buffer.from(`RIFF-webp:${sha(src)}:${p}:${req.preset}`),
        'image/webp',
      );
      pages.push({
        pageNo: p,
        ...out,
        widthPx: req.preset === 'thumb' ? 181 : 1240,
        heightPx: req.preset === 'thumb' ? 256 : 1754,
      });
    }
    return { pageCount: n, pages, engine: { name: 'fake', version: '1' } };
  }
  async toPdf(req: ToPdfRequest): Promise<ToPdfResponse> {
    this.calls.toPdf++;
    const src = await this.source(req);
    const out = await this.put(
      req.output.bucket,
      req.output.keyPrefix,
      Buffer.from(`%PDF-1.7 of ${sha(src)}`),
      'application/pdf',
    );
    return { ...out, pageCount: 1, engine: { name: 'fake', version: '1' } };
  }
}

interface FakeDoc {
  documentId: string;
  versionId: string;
  input: RegisterFromIngestInput;
  status: string;
}

interface RealCore {
  ingest: CoreIngestPort;
  access: PipeAccessPort;
  audit: PipeAuditPort;
  events: PipeEventsPort;
}

/**
 * Records what PIPE asks of CORE (T1.06 CoreIngestPort, T1.02 access, T1.03 audit, T1.04 outbox) and delegates
 * every call to the real CORE services, so the FKs between PIPE and CORE tables hold. `deniedUsers` simulates
 * a missing right without editing ACLs (real ACLs arrive in Phase 2).
 */
class SpyCore implements CoreIngestPort, PipeAccessPort, PipeAuditPort, PipeEventsPort {
  real!: RealCore;
  docs = new Map<string, FakeDoc>(); // by ingest job id
  transitions: { documentId: string; to: string }[] = [];
  filed: string[] = [];
  audit: PipeAuditEntry[] = [];
  events: EventEnvelope[] = [];
  deniedUsers = new Set<string>();
  pageCounts = new Map<string, number>();

  async registerFromIngest(trx: Tx, input: RegisterFromIngestInput) {
    const r = await this.real.ingest.registerFromIngest(trx, input);
    if (!this.docs.has(input.ingestJobId))
      this.docs.set(input.ingestJobId, {
        documentId: r.documentId,
        versionId: r.versionId,
        input,
        status: input.target.kind === 'document' ? 'active' : 'captured',
      });
    return r;
  }
  async fileFromIngest(trx: Tx, input: { ingestJobId: string; documentId: string }) {
    await this.real.ingest.fileFromIngest(trx, input);
    this.filed.push(input.documentId);
    this.byDoc(input.documentId)!.status = 'active';
  }
  async requestTransition(trx: Tx, input: RequestTransitionInput) {
    await this.real.ingest.requestTransition(trx, input);
    this.transitions.push({ documentId: input.documentId, to: input.to });
    const d = this.byDoc(input.documentId);
    if (d) d.status = input.to;
  }
  async recordPageCount(trx: Tx, input: RecordPageCountInput) {
    await this.real.ingest.recordPageCount!(trx, input);
    this.pageCounts.set(input.versionId, input.pageCount);
  }
  byDoc(documentId: string) {
    return [...this.docs.values()].find((d) => d.documentId === documentId);
  }

  async assertCanCreateInFolder(trx: Tx, userId: string, folderId: string) {
    if (this.deniedUsers.has(userId)) throw new AppError('ACL_DENIED');
    await this.real.access.assertCanCreateInFolder(trx, userId, folderId);
  }
  assertCanAddVersion(trx: Tx, userId: string, documentId: string) {
    return this.real.access.assertCanAddVersion(trx, userId, documentId);
  }
  async loadVersion(trx: Tx, userId: string, documentId: string, right: ContentRight, versionNo?: number): Promise<ContentVersionRef> {
    if (this.deniedUsers.has(userId)) throw new AppError('ACL_DENIED');
    return this.real.access.loadVersion(trx, userId, documentId, right, versionNo);
  }
  async recordView(trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>) {
    await this.real.access.recordView(trx, ref, details);
    this.audit.push({ action: 'document.viewed', actorId: null, resourceType: 'document', resourceId: ref.documentId, documentId: ref.documentId, details });
  }
  async recordDownload(trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>) {
    await this.real.access.recordDownload(trx, ref, details);
    this.audit.push({ action: 'document.downloaded', actorId: null, resourceType: 'document', resourceId: ref.documentId, documentId: ref.documentId, details });
  }
  async record(trx: Tx, entry: PipeAuditEntry) {
    await this.real.audit.record(trx, entry);
    this.audit.push(entry);
  }
  async emit(trx: Tx, event: EventEnvelope) {
    await this.real.events.emit(trx, event);
    this.events.push(event);
  }
}

// ---------------------------------------------------------------------------------------------- setup

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let aliceToken: string;
let bobToken: string;
let gToken: string;
const store = new MemoryBlobStore();
const queue = new MemoryJobQueue();
const scanner = new FakeScanner();
const imaging = new FakeImaging(store);
const core = new SpyCore();
let orchestrator: PipelineOrchestrator;
let bobId: string;

const http = () => request(app.getHttpServer());
const host = (t: TestTenant) => `${t.domain}:8080`;
const as = (t: TestTenant, token: string) => ({
  get: (url: string) =>
    http().get(url).set('Host', host(t)).set('Authorization', `Bearer ${token}`),
  post: (url: string) =>
    http().post(url).set('Host', host(t)).set('Authorization', `Bearer ${token}`),
});
const alice = () => as(acme, aliceToken);

/** Presigned upload of `data`, then complete: returns the upload id. */
async function upload(data: Buffer, filename: string, contentType: string): Promise<string> {
  const created = await alice()
    .post('/api/v1/uploads')
    .set('Idempotency-Key', randomUUID())
    .send({ filename, size: data.length, contentType })
    .expect(201);
  expect(created.body.target.kind).toBe('single');
  const put = await store.executePresigned(created.body.target.request, data);
  expect(put.status).toBe(200);
  await alice().post(`/api/v1/uploads/${created.body.id}/complete`).send({}).expect(200);
  return created.body.id as string;
}

async function ingest(uploadId: string, key = randomUUID()) {
  const r = await alice()
    .post('/api/v1/ingest')
    .set('Idempotency-Key', key)
    .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId })
    .expect(202);
  expect(r.headers.location).toBe(`/api/v1/ingest/${r.body.id}`);
  return r.body as { id: string; status: string };
}

const job = async (id: string) => (await alice().get(`/api/v1/ingest/${id}`).expect(200)).body;

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string) =>
    createTestTenant({
      platformUrl: db.url('dms_platform'),
      apiUrl: db.url('dms_api'),
      slug,
      issuer: issuer.issuerFor(`t-${slug}`),
      secretsKey: SECRETS_KEY,
    });
  acme = await mk('acme');
  globex = await mk('globex');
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
  app = await createApp({
    env,
    logger: createLogger({ service: 'test', level: 'silent' }),
    pipe: {
      queue,
      blobStore: store,
      imaging,
      scanner,
      coreIngest: core,
      access: { useValue: core },
      audit: { useValue: core },
      events: { useValue: core },
    },
  });
  await app.init();
  core.real = {
    ingest: app.get(CoreIngestService),
    access: new CorePipeAccessAdapter(app.get(FolderAccess), app.get(DocumentAccessService), app.get(PrincipalDirectory)),
    audit: new CorePipeAuditAdapter(app.get(AuditService)),
    events: new CorePipeEventsAdapter(),
  };
  for (const q of PIPE_QUEUES) await queue.createQueue(q);
  orchestrator = app.get(PipelineOrchestrator);
  // The worker side (apps/worker PipelineJobs), on the memory queue.
  await queue.work(INGEST_DLQ, async (j: ReceivedJob<{ jobId: string; stage: StageName }>) =>
    orchestrator.deadLetter(j.tenantId!, j.payload),
  );
  for (const def of Object.values(STAGE_QUEUES)) {
    await queue.work(def, async (j: ReceivedJob<{ jobId: string; stage: StageName }>) => {
      await orchestrator.handle({
        tenantId: j.tenantId!,
        payload: j.payload,
        retryCount: j.retryCount,
        retryLimit: def.options.retryLimit ?? 0,
        traceparent: j.traceparent,
        signal: j.signal,
      });
    });
  }
  aliceToken = await issuer.accessToken('t-acme', { subject: 'alice-sub', name: 'Alice Martin' });
  bobToken = await issuer.accessToken('t-acme', { subject: 'bob-sub', name: 'Bob Stone' });
  gToken = await issuer.accessToken('t-globex', { subject: 'gina-sub', name: 'Gina' });
  await alice().get('/api/v1/me').expect(200); // JIT-provisions the users (upload.created_by FK)
  bobId = (await as(acme, bobToken).get('/api/v1/me').expect(200)).body.user.id;
  const aliceId = (await alice().get('/api/v1/me').expect(200)).body.user.id as string;
  const ginaId = (await as(globex, gToken).get('/api/v1/me').expect(200)).body.user.id as string;
  // Phase 2 root ACL is "everyone: Viewer, admin: Owner": the PIPE scenarios need alice, bob and gina to write.
  await acme.grantOnRoot({ type: 'user', id: aliceId }, 8191);
  await acme.grantOnRoot({ type: 'user', id: bobId }, 8191);
  await globex.grantOnRoot({ type: 'user', id: ginaId }, 8191);
}, 180_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

beforeEach(() => {
  imaging.failNext = undefined;
});

// ---------------------------------------------------------------------------------------------- tests

describe('ingest a PDF through presigned upload (minimal profile)', () => {
  let jobId: string;
  let documentId: string;
  const pdf = fixture('invoice-3p.pdf');

  it('upload → ingest → scan, register, normalize, file → completed', async () => {
    const uploadId = await upload(pdf, 'invoice.pdf', 'application/pdf');
    const created = await ingest(uploadId);
    expect(created.status).toBe('queued');
    jobId = created.id;
    expect(queue.jobsOf('ingest.scan').at(-1)?.tx).toBeDefined(); // enqueued in the creating transaction
    await queue.drain();
    const j = await job(jobId);
    expect(j).toMatchObject({ status: 'completed', profile: 'minimal', versionNo: 1 });
    expect(j.runs.map((r: { stage: string; status: string }) => `${r.stage}:${r.status}`)).toEqual([
      'scan:done',
      'register:done',
      'normalize:done',
      'file:done',
    ]);
    documentId = j.documentId;
    const doc = core.byDoc(documentId)!;
    expect(doc.input.original).toMatchObject({
      blobSha256: sha(pdf),
      mime: 'application/pdf',
      sizeBytes: pdf.length,
      originalFilename: 'invoice.pdf',
    });
    expect(doc.status).toBe('active');
    expect(core.transitions).toContainEqual({ documentId, to: 'processing' });
    expect(core.pageCounts.get(doc.versionId)).toBe(2);
    expect(
      core.events.filter((e) => e.type === 'ingest.completed' && e.aggregate.id === jobId),
    ).toHaveLength(1);
    expect(
      core.events.some(
        (e) =>
          e.type === 'rendition.created' &&
          (e.payload as { versionId: string }).versionId === doc.versionId,
      ),
    ).toBe(true);
    expect(core.audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['upload.created', 'upload.completed', 'ingest.created']),
    );
  });

  it('the original is content-addressed in the primary volume; staging is gone; the upload is consumed', async () => {
    const uploadIdOf = (await job(jobId)).items[0].uploadId as string;
    const rows = await acme.withTenant((trx) =>
      trx.selectFrom('file_blob').selectAll().where('sha256', '=', sha(pdf)).execute(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.storage_key).toBe(
      `tenants/${acme.id}/sha256/${sha(pdf).slice(0, 2)}/${sha(pdf).slice(2, 4)}/${sha(pdf)}`,
    );
    expect(rows[0]).toMatchObject({
      scan_status: 'clean',
      scan_engine_version: 'FakeClamAV 1.0/1',
      mime: 'application/pdf',
    });
    const up = await acme.withTenant((trx) =>
      trx
        .selectFrom('upload')
        .select(['status', 'staging_key'])
        .where('id', '=', uploadIdOf)
        .executeTakeFirstOrThrow(),
    );
    expect(up.status).toBe('consumed');
    expect(
      await store.head({ bucket: 'dms-staging', key: up.staging_key as TenantKey }),
    ).toBeNull();
  });

  it('pages, renditions, thumbnail (ETag/304) and the original (302)', async () => {
    const list = await alice().get(`/api/v1/documents/${documentId}/renditions`).expect(200);
    const kinds = list.body.items
      .map((r: { kind: string; pageNo: number }) => `${r.kind}:${r.pageNo}`)
      .sort();
    expect(kinds).toEqual(['page_image:1', 'page_image:2', 'thumbnail:1', 'thumbnail:2']);
    const page = await alice()
      .get(`/api/v1/documents/${documentId}/pages/1?size=view`)
      .buffer(true)
      .expect(200);
    expect(page.headers['content-type']).toBe('image/webp');
    expect(page.headers['cache-control']).toBe('private, max-age=300');
    expect(page.body.toString()).toBe(`RIFF-webp:${sha(pdf)}:1:view`);
    await alice()
      .get(`/api/v1/documents/${documentId}/pages/1?size=view`)
      .set('If-None-Match', page.headers.etag!)
      .expect(304);
    const thumb = await alice()
      .get(`/api/v1/documents/${documentId}/thumbnail`)
      .buffer(true)
      .expect(200);
    expect(thumb.body.toString()).toBe(`RIFF-webp:${sha(pdf)}:1:thumb`);
    const orig = await alice()
      .get(`/api/v1/documents/${documentId}/content?disposition=attachment`)
      .expect(302);
    expect(orig.headers.location).toMatch(/^memory:\/\/dms-primary\//);
    expect(orig.headers['cache-control']).toBe('no-store');
    expect(
      core.audit.some((a) => a.action === 'document.downloaded' && a.documentId === documentId),
    ).toBe(true);
    await alice().get(`/api/v1/documents/${documentId}/pages/3`).expect(404);
    await alice().get(`/api/v1/documents/${documentId}/pages/1/text`).expect(501);
  });

  it('zoom is rendered on demand once, then served from the rendition', async () => {
    const before = imaging.calls.render;
    await alice().get(`/api/v1/documents/${documentId}/pages/2?size=zoom`).expect(200);
    await alice().get(`/api/v1/documents/${documentId}/pages/2?size=zoom`).expect(200);
    expect(imaging.calls.render).toBe(before + 1);
  });

  it('a duplicate delivery of any stage after completion changes nothing', async () => {
    const t0 = core.events.length;
    for (const stage of ['scan', 'register', 'normalize', 'file'] as const) {
      expect(
        await orchestrator.handle({
          tenantId: acme.id,
          payload: { jobId, stage },
          retryCount: 0,
          retryLimit: 4,
        }),
      ).toBe('stale');
    }
    expect(core.events.length).toBe(t0);
    expect((await job(jobId)).runs).toHaveLength(4);
  });

  it('only the submitter sees the job; another tenant never does', async () => {
    await as(acme, bobToken).get(`/api/v1/ingest/${jobId}`).expect(404);
    await as(globex, gToken).get(`/api/v1/ingest/${jobId}`).expect(404);
    await ingest(await upload(fixture('scan.png'), 'second.png', 'image/png')); // a second job to page through
    const mine = await alice().get('/api/v1/ingest?limit=1').expect(200);
    expect(mine.body.items).toHaveLength(1);
    expect(mine.body.nextCursor).toEqual(expect.any(String));
    const next = await alice()
      .get(`/api/v1/ingest?limit=1&cursor=${encodeURIComponent(mine.body.nextCursor)}`)
      .expect(200);
    expect(next.body.items[0]?.id).not.toBe(mine.body.items[0].id);
  });
});

describe('Idempotency-Key and upload reuse', () => {
  it('a replay returns the same job; a different body with the same key is 422; a used upload is 409', async () => {
    const uploadId = await upload(fixture('scan.png'), 'scan.png', 'image/png');
    const key = randomUUID();
    const first = await ingest(uploadId, key);
    const again = await ingest(uploadId, key);
    expect(again.id).toBe(first.id);
    expect(
      queue
        .jobsOf('ingest.scan')
        .filter((j: MemoryJob) => (j.data.payload as { jobId: string }).jobId === first.id),
    ).toHaveLength(1);
    const other = await alice()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', key)
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, comment: 'x' })
      .expect(422);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const reuse = await alice()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId })
      .expect(409);
    expect(reuse.body.code).toBe('UPLOAD_ALREADY_CONSUMED');
    await alice()
      .post('/api/v1/ingest')
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId })
      .expect(400);
    await queue.drain();
    const j = await job(first.id);
    expect(j.status).toBe('completed');
    // An image also gets a normalized PDF.
    const list = await alice().get(`/api/v1/documents/${j.documentId}/renditions`).expect(200);
    expect(list.body.items.some((r: { kind: string }) => r.kind === 'normalized_pdf')).toBe(true);
  });

  it('another user cannot use my upload; no CREATE on the folder → 403', async () => {
    const uploadId = await upload(fixture('photo.jpg'), 'photo.jpg', 'image/jpeg');
    const r = await as(acme, bobToken)
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId })
      .expect(404);
    expect(r.body.code).toBe('NOT_FOUND');
    core.deniedUsers.add(bobId);
    try {
      await as(acme, bobToken)
        .post('/api/v1/ingest')
        .set('Idempotency-Key', randomUUID())
        .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId })
        .expect(403);
    } finally {
      core.deniedUsers.delete(bobId);
    }
  });
});

describe('failures and recovery', () => {
  it('a retryable sidecar failure is retried and the job completes (attempt 2)', async () => {
    const uploadId = await upload(
      Buffer.concat([fixture('poster.pdf'), Buffer.from('\n%retry')]),
      'poster.pdf',
      'application/pdf',
    );
    const { id } = await ingest(uploadId);
    imaging.failNext = {
      op: 'inspect',
      error: new ImagingError(503, 'STORAGE_UNAVAILABLE', 'S3 down'),
    };
    await queue.drain();
    const j = await job(id);
    expect(j.status).toBe('completed');
    const normalize = j.runs.filter((r: { stage: string }) => r.stage === 'normalize');
    expect(
      normalize.map((r: { attempt: number; status: string }) => `${r.attempt}:${r.status}`),
    ).toEqual(['1:failed', '2:done']);
    expect(j.errors).toHaveLength(1);
  });

  it('a worker killed mid-stage: the next delivery closes the abandoned attempt and finishes the stage', async () => {
    const uploadId = await upload(
      Buffer.concat([fixture('rotated.pdf'), Buffer.from('\n%kill')]),
      'rotated.pdf',
      'application/pdf',
    );
    const { id } = await ingest(uploadId);
    // Run scan and register only, then simulate a crash in normalize: the attempt row stays `running`.
    await orchestrator.handle({
      tenantId: acme.id,
      payload: { jobId: id, stage: 'scan' },
      retryCount: 0,
      retryLimit: 4,
    });
    await orchestrator.handle({
      tenantId: acme.id,
      payload: { jobId: id, stage: 'register' },
      retryCount: 0,
      retryLimit: 4,
    });
    imaging.failNext = { op: 'render', error: new Error('SIGKILL') };
    await expect(
      orchestrator.handle({
        tenantId: acme.id,
        payload: { jobId: id, stage: 'normalize' },
        retryCount: 0,
        retryLimit: 4,
      }),
    ).rejects.toThrow('SIGKILL');
    await acme.withTenant((trx) =>
      trx
        .updateTable('ingest_stage_run')
        .set({ status: 'running', error: null, finished_at: null })
        .where('job_id', '=', id)
        .where('stage', '=', 'normalize')
        .execute(),
    );
    // The queue redelivers (memory queue: the queued jobs of earlier stages are stale now).
    await queue.drain();
    const j = await job(id);
    expect(j.status).toBe('completed');
    const runs = j.runs.filter((r: { stage: string }) => r.stage === 'normalize');
    expect(runs[0]).toMatchObject({
      attempt: 1,
      status: 'failed',
      error: { code: 'STAGE_TIMEOUT' },
    });
    expect(runs.at(-1)).toMatchObject({ status: 'done' });
    // Normalize again writes nothing twice: one row per (version, kind, page, params).
    const dupes = await acme.withTenant((trx) =>
      trx
        .selectFrom('rendition')
        .select(['kind', 'page_no'])
        .where('version_id', '=', j.versionId)
        .execute(),
    );
    expect(new Set(dupes.map((d) => `${d.kind}:${d.page_no}`)).size).toBe(dupes.length);
  });

  it('EICAR (multipart direct ingest): quarantined, upload consumed, job failed MALWARE, audited', async () => {
    const r = await alice()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .field('targetFolderId', acme.rootFolderId)
      .attach('file', EICAR, { filename: 'eicar.pdf', contentType: 'application/pdf' })
      .expect(202);
    await queue.drain();
    const j = await job(r.body.id);
    expect(j).toMatchObject({ status: 'failed', documentId: null });
    expect(j.errors.at(-1)).toMatchObject({ stage: 'scan', code: 'MALWARE', retryable: false });
    const uploadId = j.items[0].uploadId;
    const up = await acme.withTenant((trx) =>
      trx
        .selectFrom('upload')
        .select(['status', 'staging_key'])
        .where('id', '=', uploadId)
        .executeTakeFirstOrThrow(),
    );
    expect(up.status).toBe('consumed');
    expect(
      await store.head({ bucket: 'dms-staging', key: up.staging_key as TenantKey }),
    ).toBeNull();
    expect(
      await store.head({
        bucket: 'dms-quarantine',
        key: `tenants/${acme.id}/quarantine/${uploadId}` as TenantKey,
      }),
    ).not.toBeNull();
    expect(
      core.audit.some((a) => a.action === 'ingest.malware_detected' && a.resourceId === r.body.id),
    ).toBe(true);
    expect(
      core.events.some(
        (e) => e.type === 'ingest.failed' && (e.payload as { code: string }).code === 'MALWARE',
      ),
    ).toBe(true);
    const blobs = await acme.withTenant((trx) =>
      trx.selectFrom('file_blob').select('sha256').where('sha256', '=', sha(EICAR)).execute(),
    );
    expect(blobs).toHaveLength(0);
  });

  it.each([
    {
      name: 'a ZIP bomb named .pdf (mislabelled)',
      data: fixture('zip-bomb.zip'),
      filename: 'invoice.pdf',
      type: 'application/pdf',
      code: 'UNSUPPORTED_TYPE',
    },
    {
      name: 'an executable',
      data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]),
      filename: 'setup.png',
      type: 'image/png',
      code: 'UNSUPPORTED_TYPE',
    },
    {
      name: 'a PNG pixel bomb',
      data: fixture('pixel-bomb.png'),
      filename: 'bomb.png',
      type: 'image/png',
      code: 'FILE_TOO_LARGE',
    },
  ])(
    '$name fails in scan with $code and never reaches register',
    async ({ data, filename, type, code }) => {
      const uploadId = await upload(data, filename, type);
      const { id } = await ingest(uploadId);
      await queue.drain();
      const j = await job(id);
      expect(j.status).toBe('failed');
      expect(j.errors.at(-1)).toMatchObject({ stage: 'scan', code });
      expect(j.runs.map((r: { stage: string }) => r.stage)).toEqual(['scan']);
      expect(core.docs.has(id)).toBe(false);
    },
  );

  it('a permanent sidecar error after register fails the job and the document', async () => {
    const uploadId = await upload(
      Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%corrupt')]),
      'bad.pdf',
      'application/pdf',
    );
    const { id } = await ingest(uploadId);
    imaging.failNext = {
      op: 'inspect',
      error: new ImagingError(422, 'CORRUPT_FILE', 'broken xref'),
    };
    await queue.drain();
    const j = await job(id);
    expect(j).toMatchObject({ status: 'failed' });
    expect(j.errors.at(-1)).toMatchObject({ stage: 'normalize', code: 'CORRUPT_FILE' });
    expect(core.transitions).toContainEqual({ documentId: j.documentId, to: 'failed' });
  });
});

describe('large documents', () => {
  it('pages past the eager window are rendered on first request', async () => {
    const uploadId = await upload(
      Buffer.from('%PDF-1.7\n% PAGES=60\n%%EOF\n'),
      'big.pdf',
      'application/pdf',
    );
    const { id } = await ingest(uploadId);
    await queue.drain();
    const j = await job(id);
    expect(j.status).toBe('completed');
    const list = await alice().get(`/api/v1/documents/${j.documentId}/renditions`).expect(200);
    expect(list.body.items.filter((r: { kind: string }) => r.kind === 'page_image')).toHaveLength(
      50,
    );
    const p55 = await alice()
      .get(`/api/v1/documents/${j.documentId}/pages/55`)
      .buffer(true)
      .expect(200);
    expect(p55.body.toString()).toContain(':55:view');
    await alice().get(`/api/v1/documents/${j.documentId}/pages/61`).expect(404);
  });
});

describe('check-in through IngestSubmissionPort (CORE T1.09)', () => {
  it('submitCheckin creates a new_version job in the caller transaction; it completes without status changes', async () => {
    const first = await upload(fixture('invoice-3p.pdf'), 'v1.pdf', 'application/pdf');
    const v1 = await ingest(first);
    await queue.drain();
    const documentId = (await job(v1.id)).documentId as string;
    const v2Upload = await upload(
      Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%v2')]),
      'v2.pdf',
      'application/pdf',
    );
    const aliceId = (await alice().get('/api/v1/me').expect(200)).body.user.id as string;
    const port = app.get<IngestSubmissionPort>(INGEST_SUBMISSION_PORT);
    const submit = () =>
      acme.withTenant(
        (trx) =>
          port.submitCheckin(trx, {
            documentId,
            uploadId: v2Upload,
            comment: 'v2',
            submittedBy: aliceId,
            idempotencyKey: 'k-1',
          }),
        aliceId,
      );
    const { ingestJobId } = await submit();
    expect((await submit()).ingestJobId).toBe(ingestJobId); // replay
    const transitionsBefore = core.transitions.length;
    await queue.drain();
    const j = await job(ingestJobId);
    expect(j).toMatchObject({
      status: 'completed',
      profile: 'new_version',
      source: 'checkin',
      documentId,
    });
    expect(j.runs.map((r: { stage: string; status: string }) => `${r.stage}:${r.status}`)).toEqual([
      'scan:done',
      'register:done',
      'normalize:done',
      'cleanup:skipped',
      'ocr:skipped',
      'file:done',
    ]);
    expect(core.transitions.length).toBe(transitionsBefore); // no captured -> processing for a new version
    expect(core.docs.get(ingestJobId)!.input).toMatchObject({
      target: { kind: 'document', documentId },
      comment: 'v2',
      profile: 'new_version',
    });
  });
});
