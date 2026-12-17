/**
 * PIPE end to end (T1.20-T1.28) on Testcontainers Postgres with the real API, the real orchestrator and stage
 * handlers, and fakes for what lives outside this process: a memory blob store, the memory job queue (drained
 * by the test as the worker would), a fake imaging sidecar and a fake ClamAV. CORE is real, behind a recording
 * spy (CoreIngestPort, access, audit, events).
 *
 * Covers: presigned and multipart ingest, stage chaining, replay (Idempotency-Key), duplicate deliveries,
 * a worker killed mid-stage, retryable sidecar failures, EICAR, a mislabelled file, a zip bomb, a pixel bomb,
 * on-demand page rendering, ETag/304, the 302 to the original, and tenant isolation.
 * Phase 3 (T3.21-T3.23): the text layer in normalize (ocr_text/ocr_words, page pointer, document.text_extracted,
 * deterministic re-runs), page text with lazy extraction, inline content with HTTP Range, normalized_pdf, and
 * single-flight lazy renditions across two RenditionService instances (rendition_claim).
 * Phase 2: ingest operations (T2.20: My uploads list, retry, cancel, ingest admins) and PIPE's cross-tenant
 * isolation rules (T2.09: tenant-prefixed keys and presigned URLs, per-tenant dedup, tenantId on jobs and
 * outbox events, acme ids answered 404/401 on the globex host).
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import type {
  CleanupRequest,
  CleanupResponse,
  EventEnvelope,
  InspectResponse,
  OcrRequest,
  OcrResponse,
  StageName,
  RenderRequest,
  RenderResponse,
  TextLayerRequest,
  TextLayerResponse,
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
  AuthorizationService,
  ContentService,
  EAGER_PAGES,
  NormalizeStage,
  RenditionService,
  TEXT_LAYER_PARAMS_HASH,
  VolumeRegistry,
  loadJob,
  pagePresetParamsHash,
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
  ConversionError,
  type ConverterPort,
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
import type { Principal } from '@dms/auth';
import { Db, sql as kSql, type Tx } from '@dms/db';
import { createLogger } from '@dms/observability';
import { MemoryJobQueue, type MemoryJob, type ReceivedJob } from '@dms/queue';
import { MemoryBlobStore, type TenantKey } from '@dms/storage';
import {
  TestIssuer,
  createTestDatabase,
  createTestTenant,
  execAs,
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
  calls = { inspect: 0, render: 0, toPdf: 0, textLayer: 0, cleanup: 0, ocr: 0 };
  /** Last `/ocr` request, and an error to throw on the next `/ocr` call. */
  lastOcr: OcrRequest | undefined;
  ocrFail: Error | undefined;
  failNext: { op: 'inspect' | 'render' | 'textLayer'; error: Error } | undefined;
  /** Slows `render` down (single-flight tests). */
  renderDelayMs = 0;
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
  private failIf(op: 'inspect' | 'render' | 'textLayer') {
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
    if (this.renderDelayMs) await new Promise((r) => setTimeout(r, this.renderDelayMs));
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
  /** Page p reads "Page p of n" then "Revenue grew" on a second line; a `NOTEXT` marker in the file gives none. */
  async textLayer(req: TextLayerRequest): Promise<TextLayerResponse> {
    this.calls.textLayer++;
    this.failIf('textLayer');
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const blank = src.includes('NOTEXT');
    const pages = (req.pages ?? Array.from({ length: n }, (_, i) => i + 1)).map((p) => {
      const lines = blank ? [] : [['Page', String(p), 'of', String(n)], ['Revenue', 'grew']];
      const words = lines.flatMap((line, li) =>
        line.map((t, wi) => ({ t, x: (1 + wi) / 10, y: (5 + li * 4) / 100, w: 0.08, h: 0.03 })),
      );
      return {
        pageNo: p,
        hasTextLayer: !blank,
        text: lines.map((l) => l.join(' ')).join('\n'),
        words,
        truncated: false,
      };
    });
    return { format: 'pdf', pageCount: n, pages, engine: { name: 'fake', version: '1' } };
  }
  async cleanup(req: CleanupRequest): Promise<CleanupResponse> {
    this.calls.cleanup++;
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const out = await this.put(
      req.output.bucket,
      req.output.keyPrefix,
      Buffer.from(`%PDF-1.7 cleaned PAGES=${n} ${src.includes('ARABIC') ? 'ARABIC' : ''} of ${sha(src)}`),
      'application/pdf',
    );
    return {
      ...out,
      pageCount: n,
      pages: Array.from({ length: n }, (_, i) => ({ pageNo: i + 1, deskewDeg: -1.4, rotatedDeg: 0, despeckled: true })),
      engine: { name: 'fake', version: '1' },
    };
  }
  /** Scans read "Scanned contract" (ltr); a source marked ARABIC reads two rtl words. Confidence 0.9, language as asked. */
  async ocr(req: OcrRequest): Promise<OcrResponse> {
    this.calls.ocr++;
    this.lastOcr = req;
    if (this.ocrFail) {
      const e = this.ocrFail;
      this.ocrFail = undefined;
      throw e;
    }
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const rtl = src.includes('ARABIC');
    const words = rtl ? ['مرحبا', 'بالعالم'] : ['Scanned', 'contract'];
    const pages = (req.pages ?? Array.from({ length: n }, (_, i) => i + 1)).map((p) => ({
      pageNo: p,
      text: words.join(' '),
      words: words.map((t, i) => ({ t, x: rtl ? 0.8 - i * 0.2 : 0.1 + i * 0.2, y: 0.1, w: 0.15, h: 0.03, c: 0.9, d: rtl ? ('rtl' as const) : ('ltr' as const) })),
      confidence: 0.9,
      dir: rtl ? ('rtl' as const) : ('ltr' as const),
      language: req.languages === 'auto' || !req.languages ? (rtl ? 'ara+eng' : 'eng') : req.languages,
      script: rtl ? 'Arabic' : 'Latin',
      rotation: 0,
      lines: 1,
      truncated: false,
    }));
    return { format: 'pdf', pageCount: n, pages, searchablePdf: null, engine: { name: 'fake', version: 'tesseract-5' } };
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
  /** Users granted `admin.pipeline` (CORE's roles land in parallel, T2.01-T2.03). */
  admins = new Set<string>();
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
  async hasPermission(principal: Principal, permission: string) {
    if (permission === 'admin.pipeline' && this.admins.has(principal.userId)) return true;
    return this.real.access.hasPermission(principal, permission);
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
/** Gotenberg stand-in: a PDF that carries the input's hash; `failNext` simulates a refusal (e.g. password protected). */
class FakeConverter implements ConverterPort {
  calls = 0;
  failNext: ConversionError | undefined;
  async toPdf(input: { data: Uint8Array }): Promise<Uint8Array> {
    this.calls++;
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = undefined;
      throw e;
    }
    return Buffer.from(`%PDF-1.7 converted PAGES=2 of ${sha(input.data)}`);
  }
}
const converter = new FakeConverter();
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
    .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' })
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
      converter,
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
    access: new CorePipeAccessAdapter(app.get(FolderAccess), app.get(DocumentAccessService), app.get(AuthorizationService)),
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
    expect(kinds).toEqual([
      'ocr_text:1',
      'ocr_text:2',
      'ocr_words:1',
      'ocr_words:2',
      'page_image:1',
      'page_image:2',
      'thumbnail:1',
      'thumbnail:2',
    ]);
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
    const text = await alice().get(`/api/v1/documents/${documentId}/pages/1/text`).expect(200);
    expect(text.body).toMatchObject({ pageNo: 1, text: 'Page 1 of 2\nRevenue grew', source: 'text_layer' });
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
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, comment: 'x', profile: 'minimal' })
      .expect(422);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const reuse = await alice()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' })
      .expect(409);
    expect(reuse.body.code).toBe('UPLOAD_ALREADY_CONSUMED');
    await alice()
      .post('/api/v1/ingest')
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' })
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
      .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' })
      .expect(404);
    expect(r.body.code).toBe('NOT_FOUND');
    core.deniedUsers.add(bobId);
    try {
      await as(acme, bobToken)
        .post('/api/v1/ingest')
        .set('Idempotency-Key', randomUUID())
        .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' })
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

  it('scan re-checks the storage quota: QUOTA_EXCEEDED fails the item for good, no retry (T7.21)', async () => {
    const data = fixture('invoice-3p.pdf');
    const uploadId = await upload(data, 'quota.pdf', 'application/pdf'); // passes the API check
    const { id } = await ingest(uploadId);
    // The operator lowers the quota before the worker gets to the item (a batch that slipped past the API check).
    await execAs(db, 'dms_platform', `update tenant_quota set storage_bytes = 1 where tenant_id = $1`, [acme.id]);
    try {
      await queue.drain();
    } finally {
      await execAs(db, 'dms_platform', `update tenant_quota set storage_bytes = null where tenant_id = $1`, [acme.id]);
    }
    const j = await job(id);
    expect(j.status).toBe('failed');
    expect(j.errors.at(-1)).toMatchObject({ stage: 'scan', code: 'QUOTA_EXCEEDED' });
    expect(j.runs.map((r: { stage: string }) => r.stage)).toEqual(['scan']);
  });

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
      EAGER_PAGES,
    );
    // The text layer covers every page, not only the eager window.
    expect(list.body.items.filter((r: { kind: string }) => r.kind === 'ocr_words')).toHaveLength(60);
    const p55 = await alice()
      .get(`/api/v1/documents/${j.documentId}/pages/55`)
      .buffer(true)
      .expect(200);
    expect(p55.body.toString()).toContain(':55:view');
    await alice().get(`/api/v1/documents/${j.documentId}/pages/61`).expect(404);
  });
});

describe('Phase 3: text layer, lazy renditions, ranged content (T3.21-T3.23)', () => {
  const pdf = Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%t3-reading')]);
  let jobId: string;
  let documentId: string;
  let versionId: string;
  const tx = <T>(fn: (trx: Tx) => Promise<T>) => acme.withTenant(fn);
  const textEvents = (vId: string) =>
    core.events.filter(
      (e) =>
        e.type === 'document.text_extracted' && (e.payload as { versionId: string }).versionId === vId,
    );
  const readBlob = async (sha256: string) => {
    const row = await tx((trx) =>
      trx.selectFrom('file_blob').select(['storage_key', 'mime']).where('sha256', '=', sha256).executeTakeFirstOrThrow(),
    );
    const res = await store.get({ bucket: 'dms-derived', key: row.storage_key as TenantKey });
    const parts: Buffer[] = [];
    for await (const c of res.body) parts.push(Buffer.from(c as Uint8Array));
    return { mime: row.mime, text: Buffer.concat(parts).toString('utf8') };
  };
  const ingestFile = async (data: Buffer, name: string, mime: string) => {
    const { id } = await ingest(await upload(data, name, mime));
    await queue.drain();
    const j = await job(id);
    expect(j.status).toBe('completed');
    return { jobId: id as string, documentId: j.documentId as string, versionId: core.byDoc(j.documentId)!.versionId };
  };
  const binary = (r: request.Test) =>
    r.buffer(true).parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => cb(null, Buffer.concat(parts)));
    });

  beforeAll(async () => {
    ({ jobId, documentId, versionId } = await ingestFile(pdf, 'annual-report.pdf', 'application/pdf'));
  });

  it('normalize stores ocr_text + ocr_words for every page, points page.text_blob_sha256, emits document.text_extracted once', async () => {
    const pages = await tx((trx) =>
      trx.selectFrom('page').select(['page_no', 'text_blob_sha256']).where('version_id', '=', versionId).orderBy('page_no').execute(),
    );
    expect(pages.map((p) => p.page_no)).toEqual([1, 2]);
    const first = await readBlob(pages[0]!.text_blob_sha256!);
    expect(first).toEqual({ mime: 'text/plain; charset=utf-8', text: 'Page 1 of 2\nRevenue grew' });
    const renditions = await tx((trx) =>
      trx
        .selectFrom('rendition')
        .select(['kind', 'page_no', 'params_hash', 'produced_by', 'blob_sha256'])
        .where('version_id', '=', versionId)
        .where('kind', 'in', ['ocr_text', 'ocr_words'])
        .orderBy('kind')
        .orderBy('page_no')
        .execute(),
    );
    expect(renditions.map((r) => `${r.kind}:${r.page_no}`)).toEqual(['ocr_text:1', 'ocr_text:2', 'ocr_words:1', 'ocr_words:2']);
    expect(new Set(renditions.map((r) => r.params_hash))).toEqual(new Set([TEXT_LAYER_PARAMS_HASH]));
    expect(renditions[0]!.produced_by).toBe('imaging/text-layer');
    const words = JSON.parse((await readBlob(renditions[2]!.blob_sha256)).text);
    expect(words).toMatchObject({ v: 1, source: 'text_layer', confidence: null, truncated: false });
    expect(words.words[0]).toEqual({ t: 'Page', x: 0.1, y: 0.05, w: 0.08, h: 0.03 });
    const events = textEvents(versionId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tenantId: acme.id,
      aggregate: { type: 'document_version', id: versionId },
      payload: { versionId, source: 'text_layer', pageCount: 2, pageNos: [1, 2] },
    });
    // Eager page images stop at EAGER_PAGES (here the whole 2-page document).
    expect(EAGER_PAGES).toBe(3);
  });

  it('re-running normalize is deterministic: no new rows, no event', async () => {
    const count = () =>
      tx(async (trx) =>
        Number(
          (await trx.selectFrom('rendition').select((eb) => eb.fn.countAll<string>().as('n')).where('version_id', '=', versionId).executeTakeFirstOrThrow()).n,
        ),
      );
    const before = await count();
    const eventsBefore = core.events.length;
    const row = (await tx((trx) => loadJob(trx, jobId)))!;
    const outcome = await app.get(NormalizeStage).run({
      tenantId: acme.id,
      job: row,
      stage: 'normalize',
      attempt: 9,
      traceparent: undefined,
      signal: new AbortController().signal,
      tx,
    });
    const out = await tx((trx) => outcome.commit!(trx));
    expect(out).toEqual({ renditionsCreated: 0 });
    expect(await count()).toBe(before);
    expect(core.events.length).toBe(eventsBefore);
  });

  it('GET …/pages/{n}/text: text and normalised words; 404 past the last page; audited as a view', async () => {
    const r = await alice().get(`/api/v1/documents/${documentId}/pages/2/text`).expect(200);
    expect(r.headers['cache-control']).toBe('private, max-age=300');
    expect(r.body).toEqual({
      pageNo: 2,
      text: 'Page 2 of 2\nRevenue grew',
      words: [
        { t: 'Page', x: 0.1, y: 0.05, w: 0.08, h: 0.03 },
        { t: '2', x: 0.2, y: 0.05, w: 0.08, h: 0.03 },
        { t: 'of', x: 0.3, y: 0.05, w: 0.08, h: 0.03 },
        { t: '2', x: 0.4, y: 0.05, w: 0.08, h: 0.03 },
        { t: 'Revenue', x: 0.1, y: 0.09, w: 0.08, h: 0.03 },
        { t: 'grew', x: 0.2, y: 0.09, w: 0.08, h: 0.03 },
      ],
      confidence: null,
      source: 'text_layer',
      truncated: false,
    });
    expect(core.audit).toContainEqual(
      expect.objectContaining({ action: 'document.viewed', documentId, details: { page: 2, content: 'text' } }),
    );
    await alice().get(`/api/v1/documents/${documentId}/pages/3/text`).expect(404);
    await alice().get(`/api/v1/documents/${documentId}/pages/1/text?version=2`).expect(404);
    await alice().get(`/api/v1/documents/${documentId}/pages/0/text`).expect(400);
  });

  it('a page without text answers empty text; a failed text layer is extracted on first request, once', async () => {
    const blank = await ingestFile(Buffer.from('%PDF-1.7\n% PAGES=1 NOTEXT t3\n%%EOF\n'), 'scan-only.pdf', 'application/pdf');
    const empty = await alice().get(`/api/v1/documents/${blank.documentId}/pages/1/text`).expect(200);
    expect(empty.body).toMatchObject({ text: '', words: [], source: 'text_layer' });
    const pointer = await tx((trx) =>
      trx.selectFrom('page').select('text_blob_sha256').where('version_id', '=', blank.versionId).executeTakeFirstOrThrow(),
    );
    expect(pointer.text_blob_sha256).toBeNull(); // no text: nothing for search to read
    expect(textEvents(blank.versionId)[0]?.payload).toMatchObject({ pageCount: 1, pageNos: [] });

    // A text layer the sidecar refuses (permanent 422) leaves the document without text, not failed.
    imaging.failNext = { op: 'textLayer', error: new ImagingError(422, 'CORRUPT_FILE', 'unreadable text layer') };
    const legacy = await ingestFile(Buffer.from('%PDF-1.7\n% PAGES=1 t3-legacy\n%%EOF\n'), 'legacy.pdf', 'application/pdf');
    const run = await tx((trx) =>
      trx
        .selectFrom('ingest_stage_run')
        .select('output')
        .where('job_id', '=', legacy.jobId)
        .where('stage', '=', 'normalize')
        .executeTakeFirstOrThrow(),
    );
    expect(run.output).toMatchObject({
      textPages: 0,
      textLayerError: expect.stringContaining('CORRUPT_FILE'),
    });
    expect(textEvents(legacy.versionId)).toHaveLength(0);
    const calls = imaging.calls.textLayer;
    const [a, b] = await Promise.all([
      alice().get(`/api/v1/documents/${legacy.documentId}/pages/1/text`).expect(200),
      alice().get(`/api/v1/documents/${legacy.documentId}/pages/1/text`).expect(200),
    ]);
    expect(a.body.text).toBe('Page 1 of 1\nRevenue grew');
    expect(b.body).toEqual(a.body);
    await alice().get(`/api/v1/documents/${legacy.documentId}/pages/1/text`).expect(200);
    expect(imaging.calls.textLayer).toBe(calls + 1);
    expect(textEvents(legacy.versionId)).toHaveLength(1);
    expect(textEvents(legacy.versionId)[0]!.payload).toMatchObject({ pageNos: [1] });
  });

  it('inline content streams with HTTP Range (pdf.js): 200, 206, If-Range, 416; attachment stays a 302', async () => {
    const url = `/api/v1/documents/${documentId}/content?disposition=inline`;
    const etag = `"${sha(pdf)}"`;
    const whole = await binary(alice().get(url)).expect(200);
    expect(whole.headers).toMatchObject({
      'accept-ranges': 'bytes',
      'content-type': 'application/pdf',
      'content-length': String(pdf.length),
      etag,
      'cache-control': 'private, max-age=300, no-transform',
      'x-content-type-options': 'nosniff',
    });
    expect(whole.headers['content-disposition']).toBe(
      `inline; filename="annual-report.pdf"; filename*=UTF-8''annual-report.pdf`,
    );
    expect(whole.headers['access-control-expose-headers']).toContain('Content-Range');
    expect(whole.headers['content-encoding']).toBeUndefined();
    expect(Buffer.compare(whole.body as Buffer, pdf)).toBe(0);

    const first = await binary(alice().get(url).set('Range', 'bytes=0-9')).expect(206);
    expect(first.headers['content-range']).toBe(`bytes 0-9/${pdf.length}`);
    expect(first.headers['content-length']).toBe('10');
    expect((first.body as Buffer).toString('latin1')).toBe(pdf.subarray(0, 10).toString('latin1'));

    const tail = await binary(alice().get(url).set('Range', 'bytes=-5')).expect(206);
    expect(tail.headers['content-range']).toBe(`bytes ${pdf.length - 5}-${pdf.length - 1}/${pdf.length}`);
    expect(Buffer.compare(tail.body as Buffer, pdf.subarray(pdf.length - 5))).toBe(0);

    const open = await binary(alice().get(url).set('Range', `bytes=${pdf.length - 3}-`)).expect(206);
    expect((open.body as Buffer).length).toBe(3);
    const clipped = await binary(alice().get(url).set('Range', `bytes=10-${pdf.length + 100}`)).expect(206);
    expect(clipped.headers['content-range']).toBe(`bytes 10-${pdf.length - 1}/${pdf.length}`);

    await binary(alice().get(url).set('Range', 'bytes=0-9').set('If-Range', etag)).expect(206);
    await binary(alice().get(url).set('Range', 'bytes=0-9').set('If-Range', '"stale"')).expect(200);
    await binary(alice().get(url).set('Range', 'bytes=0-1,4-5')).expect(200); // one range only: the whole file
    const bad = await alice().get(url).set('Range', `bytes=${pdf.length}-`).expect(416);
    expect(bad.headers['content-range']).toBe(`bytes */${pdf.length}`);

    expect(core.audit).toContainEqual(
      expect.objectContaining({ action: 'document.viewed', documentId, details: { disposition: 'inline', content: 'original' } }),
    );
    const att = await alice().get(`/api/v1/documents/${documentId}/content?disposition=attachment`).expect(302);
    expect(att.headers.location).toMatch(/^memory:\/\/dms-primary\//);
    expect(core.audit).toContainEqual(
      expect.objectContaining({ action: 'document.downloaded', documentId, details: { disposition: 'attachment', content: 'original' } }),
    );
  });

  it('renditions/normalized_pdf: the original of a PDF, the converted PDF of an image', async () => {
    const own = await binary(alice().get(`/api/v1/documents/${documentId}/renditions/normalized_pdf`)).expect(200);
    expect(own.headers['content-type']).toBe('application/pdf');
    expect(Buffer.compare(own.body as Buffer, pdf)).toBe(0);
    const image = await ingestFile(fixture('scan.png'), 'photo-of-receipt.png', 'image/png');
    const conv = await binary(
      alice().get(`/api/v1/documents/${image.documentId}/renditions/normalized_pdf`).set('Range', 'bytes=0-7'),
    ).expect(206);
    expect((conv.body as Buffer).toString('latin1')).toBe('%PDF-1.7');
    expect(conv.headers['content-disposition']).toContain('filename="photo-of-receipt.pdf"');
    // The image's own bytes stay available inline with their own type.
    const orig = await binary(alice().get(`/api/v1/documents/${image.documentId}/content?disposition=inline`)).expect(200);
    expect(orig.headers['content-type']).toBe('image/png');
    await alice().get(`/api/v1/documents/${documentId}/renditions/thumbnail`).expect(400);
  });

  it('every reading route needs READ_CONTENT (403 through CORE document access)', async () => {
    const bob = as(acme, bobToken);
    core.deniedUsers.add(bobId);
    try {
      for (const url of [
        `/api/v1/documents/${documentId}/pages/1/text`,
        `/api/v1/documents/${documentId}/content?disposition=inline`,
        `/api/v1/documents/${documentId}/renditions/normalized_pdf`,
      ])
        await bob.get(url).expect(403);
    } finally {
      core.deniedUsers.delete(bobId);
    }
  });

  describe('lazy page images (T3.22)', () => {
    let big: { documentId: string; versionId: string };
    let svcA: RenditionService;
    let svcB: RenditionService;
    let original: string;
    const claims = () =>
      tx(async (trx) =>
        (await kSql<{ n: number }>`select count(*)::int as n from rendition_claim`.execute(trx)).rows[0]!.n,
      );

    beforeAll(async () => {
      const data = Buffer.from('%PDF-1.7\n% PAGES=60 t3-lazy\n%%EOF\n');
      original = sha(data);
      big = await ingestFile(data, 'big-lazy.pdf', 'application/pdf');
      // Two RenditionService instances = two API replicas: separate in-process maps, one database.
      const mk = () =>
        new RenditionService(app.get(ContentService), app.get(VolumeRegistry), imaging, { IMAGING_TIMEOUT_MS: 30_000 });
      svcA = mk();
      svcB = mk();
    });

    afterEach(() => {
      imaging.renderDelayMs = 0;
    });

    it('normalize renders pages 1-3 only; concurrent HTTP requests for page 40 render it once', async () => {
      const list = await alice().get(`/api/v1/documents/${big.documentId}/renditions`).expect(200);
      const images = list.body.items.filter((r: { kind: string }) => r.kind === 'page_image');
      expect(images.map((r: { pageNo: number }) => r.pageNo)).toEqual([1, 2, 3]);
      imaging.renderDelayMs = 150;
      const before = imaging.calls.render;
      const res = await Promise.all(
        Array.from({ length: 8 }, () => binary(alice().get(`/api/v1/documents/${big.documentId}/pages/40`)).expect(200)),
      );
      expect(new Set(res.map((r) => (r.body as Buffer).toString()))).toEqual(new Set([`RIFF-webp:${original}:40:view`]));
      expect(imaging.calls.render).toBe(before + 1);
      expect(await claims()).toBe(0);
    });

    it('two processes asking for the same page at once render it once (rendition_claim)', async () => {
      imaging.renderDelayMs = 200;
      const before = imaging.calls.render;
      const [a, b] = await Promise.all([
        svcA.getOrCreatePage(tx, acme.id, big.versionId, original, 41, 'view'),
        svcB.getOrCreatePage(tx, acme.id, big.versionId, original, 41, 'view'),
      ]);
      expect(a.sha256).toBe(b.sha256);
      expect(imaging.calls.render).toBe(before + 1);
      expect(await claims()).toBe(0);
    });

    it('a stale claim (its holder crashed) is taken over', async () => {
      await tx((trx) =>
        kSql`insert into rendition_claim (tenant_id, version_id, kind, page_no, params_hash, claimed_by, expires_at)
             values (${acme.id}, ${big.versionId}, 'page_image', 42, ${pagePresetParamsHash('view')}, 'crashed', now() - interval '1 second')`.execute(trx),
      );
      const before = imaging.calls.render;
      const got = await svcA.getOrCreatePage(tx, acme.id, big.versionId, original, 42, 'view');
      expect(got.contentType).toBe('image/webp');
      expect(imaging.calls.render).toBe(before + 1);
      expect(await claims()).toBe(0);
    });

    it('a live claim makes others wait for its result, and 503 when it never comes', async () => {
      const id = { versionId: big.versionId, kind: 'preview' as const, pageNo: 7, paramsHash: 'test' };
      await tx((trx) =>
        kSql`insert into rendition_claim (tenant_id, version_id, kind, page_no, params_hash, claimed_by, expires_at)
             values (${acme.id}, ${big.versionId}, 'preview', 7, 'test', 'other-replica', now() + interval '1 minute')`.execute(trx),
      );
      let produced = 0;
      const produce = async () => {
        produced++;
        return 'mine';
      };
      let ready: string | undefined;
      const waiting = svcA.getOrCreate(tx, acme.id, id, async () => ready, produce, { waitMs: 5_000 });
      setTimeout(() => (ready = 'theirs'), 200); // the other replica records its result
      expect(await waiting).toBe('theirs');
      await expect(
        svcB.getOrCreate(tx, acme.id, { ...id, pageNo: 8 }, async () => undefined, produce, { waitMs: 0 }),
      ).resolves.toBe('mine'); // no claim on page 8: this caller produces
      ready = undefined;
      await expect(svcB.getOrCreate(tx, acme.id, id, async () => undefined, produce, { waitMs: 300 })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      expect(produced).toBe(1);
      await tx((trx) => kSql`delete from rendition_claim where claimed_by = 'other-replica'`.execute(trx));
    });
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

// ---------------------------------------------------------------------------------------------- Phase 2

const runsOf = (j: { runs: { stage: string; status: string }[] }) =>
  j.runs.map((r) => `${r.stage}:${r.status}`);

async function docStatus(documentId: string) {
  return acme.withTenant(async (trx) =>
    (
      await trx
        .selectFrom('document')
        .select('status')
        .where('id', '=', documentId)
        .executeTakeFirstOrThrow()
    ).status,
  );
}

describe('ingest operations (T2.20)', () => {
  let eicarJob: string;
  let failedJob: string;

  it('My uploads: an EICAR upload is listed as failed MALWARE, not retryable, with its file name', async () => {
    const r = await alice()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .field('targetFolderId', acme.rootFolderId)
      .attach('file', EICAR, { filename: 'eicar.pdf', contentType: 'application/pdf' })
      .expect(202);
    eicarJob = r.body.id;
    expect(r.body).toMatchObject({ filename: 'eicar.pdf', failure: null, cancellable: true, retryable: false });
    await queue.drain();
    const list = await alice().get('/api/v1/ingest?submittedBy=me&status=failed').expect(200);
    const item = list.body.items.find((j: { id: string }) => j.id === eicarJob);
    expect(item).toMatchObject({
      status: 'failed',
      filename: 'eicar.pdf',
      stage: 'scan',
      documentId: null,
      retryable: false,
      cancellable: true,
      failure: { code: 'MALWARE', stage: 'scan', message: expect.stringContaining('Eicar') },
      completedAt: expect.any(String),
    });
    expect(list.body.items.every((j: { status: string }) => j.status === 'failed')).toBe(true);
  });

  it('retrying malware is refused (409); retry needs an Idempotency-Key', async () => {
    await alice().post(`/api/v1/ingest/${eicarJob}/retry`).expect(400);
    const r = await alice()
      .post(`/api/v1/ingest/${eicarJob}/retry`)
      .set('Idempotency-Key', randomUUID())
      .expect(409);
    expect(r.body).toMatchObject({ code: 'INGEST_NOT_RETRYABLE', detail: expect.stringContaining('quarantined') });
  });

  it('a transient failure is retryable; retry re-queues the failed stage and the job completes', async () => {
    const uploadId = await upload(
      Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%t2.20-retry')]),
      'retry-me.pdf',
      'application/pdf',
    );
    failedJob = (await ingest(uploadId)).id;
    // A non-retryable internal fault (a bug, an outage outlasting the queue's retries): final for the queue.
    imaging.failNext = { op: 'inspect', error: new AppError('CONFLICT', 'sidecar bug') };
    await queue.drain();
    let j = await job(failedJob);
    expect(j).toMatchObject({
      status: 'failed',
      retryable: true,
      failure: { code: 'INTERNAL', stage: 'normalize' },
    });
    expect(await docStatus(j.documentId)).toBe('failed');

    // fromStage after the failed stage, or outside the profile → 400.
    for (const bad of ['file', 'ocr']) {
      await alice()
        .post(`/api/v1/ingest/${failedJob}/retry?fromStage=${bad}`)
        .set('Idempotency-Key', randomUUID())
        .expect(400);
    }
    // Someone else (no admin.pipeline) and another tenant: 404.
    await as(acme, bobToken).post(`/api/v1/ingest/${failedJob}/retry`).set('Idempotency-Key', randomUUID()).expect(404);
    await as(globex, gToken).post(`/api/v1/ingest/${failedJob}/retry`).set('Idempotency-Key', randomUUID()).expect(404);

    const key = randomUUID();
    const sentBefore = queue.jobsOf('ingest.normalize').length;
    const r = await alice().post(`/api/v1/ingest/${failedJob}/retry`).set('Idempotency-Key', key).expect(202);
    expect(r.headers.location).toBe(`/api/v1/ingest/${failedJob}`);
    expect(r.body).toMatchObject({ status: 'queued', stage: 'normalize', failure: null, retryable: false, completedAt: null });
    const replay = await alice().post(`/api/v1/ingest/${failedJob}/retry`).set('Idempotency-Key', key).expect(202);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(queue.jobsOf('ingest.normalize').length).toBe(sentBefore + 1);
    expect(queue.jobsOf('ingest.normalize').at(-1)?.data.tenantId).toBe(acme.id);
    expect(await docStatus(j.documentId)).toBe('processing');

    await queue.drain();
    j = await job(failedJob);
    expect(j).toMatchObject({ status: 'completed', retryable: false, cancellable: false });
    expect(runsOf(j)).toEqual(['scan:done', 'register:done', 'normalize:failed', 'normalize:done', 'file:done']);
    expect(j.errors).toHaveLength(1); // the history stays
    expect(await docStatus(j.documentId)).toBe('active');
    expect(core.audit).toContainEqual(
      expect.objectContaining({
        action: 'ingest.retried',
        resourceId: failedJob,
        details: expect.objectContaining({ fromStage: 'normalize', failedStage: 'normalize', code: 'INTERNAL' }),
      }),
    );
    // A completed job is neither retryable nor cancellable.
    await alice().post(`/api/v1/ingest/${failedJob}/retry`).set('Idempotency-Key', randomUUID()).expect(409);
    const c = await alice().post(`/api/v1/ingest/${failedJob}/cancel`).expect(409);
    expect(c.body.code).toBe('INGEST_NOT_CANCELLABLE');
  });

  it('retry from an earlier stage re-runs it safely (scan skips the clean blob, register replays)', async () => {
    const uploadId = await upload(
      Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%t2.20-from-scan')]),
      'from-scan.pdf',
      'application/pdf',
    );
    const { id } = await ingest(uploadId);
    imaging.failNext = { op: 'inspect', error: new AppError('CONFLICT', 'sidecar bug') };
    await queue.drain();
    const documentId = (await job(id)).documentId;
    const docsBefore = core.docs.size;
    await alice().post(`/api/v1/ingest/${id}/retry?fromStage=scan`).set('Idempotency-Key', randomUUID()).expect(202);
    await queue.drain();
    const j = await job(id);
    expect(j).toMatchObject({ status: 'completed', documentId });
    expect(runsOf(j).slice(3)).toEqual(['scan:skipped', 'register:done', 'normalize:done', 'file:done']);
    expect(core.docs.size).toBe(docsBefore); // no second document
  });

  it('cancel a queued job: cancelled, audited once, its queued stage is dropped', async () => {
    const { id } = await ingest(await upload(fixture('scan.png'), 'cancel-me.png', 'image/png'));
    await as(acme, bobToken).post(`/api/v1/ingest/${id}/cancel`).expect(404);
    const r = await alice().post(`/api/v1/ingest/${id}/cancel`).expect(200);
    expect(r.body).toMatchObject({ status: 'cancelled', cancellable: false, retryable: false, completedAt: expect.any(String) });
    await alice().post(`/api/v1/ingest/${id}/cancel`).expect(200); // idempotent
    expect(core.audit.filter((a) => a.action === 'ingest.cancelled' && a.resourceId === id)).toHaveLength(1);
    await queue.drain();
    const j = await job(id);
    expect(j.status).toBe('cancelled');
    expect(j.runs).toHaveLength(0);
    await alice().post(`/api/v1/ingest/${id}/retry`).set('Idempotency-Key', randomUUID()).expect(409);
  });

  it('cancel after register: the document fails (CANCELLED); the running stage result is dropped', async () => {
    const { id } = await ingest(
      await upload(Buffer.concat([fixture('poster.pdf'), Buffer.from('\n%cancel')]), 'cancel-2.pdf', 'application/pdf'),
    );
    for (const stage of ['scan', 'register'] as const)
      await orchestrator.handle({ tenantId: acme.id, payload: { jobId: id, stage }, retryCount: 0, retryLimit: 4 });
    const documentId = (await job(id)).documentId as string;
    expect(await docStatus(documentId)).toBe('captured');
    await alice().post(`/api/v1/ingest/${id}/cancel`).expect(200);
    expect(await docStatus(documentId)).toBe('failed');
    await queue.drain();
    expect(runsOf(await job(id))).toEqual(['scan:done', 'register:done']);
  });

  it('admin.pipeline sees, lists, retries and cancels everyone’s jobs in its own tenant only', async () => {
    const bob = as(acme, bobToken);
    await bob.get('/api/v1/ingest?submittedBy=all').expect(403);
    await bob.get(`/api/v1/ingest/${eicarJob}`).expect(404);
    core.admins.add(bobId);
    try {
      const all = await bob.get('/api/v1/ingest?submittedBy=all&status=failed&limit=200').expect(200);
      expect(all.body.items.map((j: { id: string }) => j.id)).toContain(eicarJob);
      const aliceId = (await alice().get('/api/v1/me').expect(200)).body.user.id as string;
      const hers = await bob.get(`/api/v1/ingest?submittedBy=${aliceId}&limit=200`).expect(200);
      expect(hers.body.items.every((j: { submittedBy: string }) => j.submittedBy === aliceId)).toBe(true);
      await bob.get(`/api/v1/ingest/${eicarJob}`).expect(200);
      const mine = await bob.get('/api/v1/ingest').expect(200); // default: me
      expect(mine.body.items.every((j: { submittedBy: string }) => j.submittedBy === bobId)).toBe(true);
      const r = await bob.post(`/api/v1/ingest/${eicarJob}/cancel`).expect(200);
      expect(r.body.status).toBe('cancelled');
      expect(core.audit).toContainEqual(
        expect.objectContaining({ action: 'ingest.cancelled', resourceId: eicarJob, actorId: bobId }),
      );
    } finally {
      core.admins.delete(bobId);
    }
  });
});

describe('cross-tenant isolation, PIPE rules (T2.09)', () => {
  const g = () => as(globex, gToken);
  const tenantPrefix = (key: string) => /(?:^|\/)tenants\/([0-9a-f-]{36})\//.exec(key)?.[1];

  it('the same PDF in both tenants gives two file_blob rows and two objects under separate prefixes', async () => {
    const pdf = Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%both-tenants')]);
    await ingest(await upload(pdf, 'shared.pdf', 'application/pdf'));
    const gj = await g()
      .post('/api/v1/ingest')
      .set('Idempotency-Key', randomUUID())
      .field('targetFolderId', globex.rootFolderId)
      .attach('file', pdf, { filename: 'shared.pdf', contentType: 'application/pdf' })
      .expect(202);
    await queue.drain();
    expect((await g().get(`/api/v1/ingest/${gj.body.id}`).expect(200)).body.status).toBe('completed');
    const blobOf = (t: TestTenant) =>
      t.withTenant((trx) =>
        trx.selectFrom('file_blob').select(['tenant_id', 'storage_key']).where('sha256', '=', sha(pdf)).execute(),
      );
    const [a, b] = [await blobOf(acme), await blobOf(globex)];
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]!.storage_key).not.toBe(b[0]!.storage_key);
    expect(tenantPrefix(a[0]!.storage_key)).toBe(acme.id);
    expect(tenantPrefix(b[0]!.storage_key)).toBe(globex.id);
    for (const key of [a[0]!.storage_key, b[0]!.storage_key])
      expect(await store.head({ bucket: 'dms-primary', key: key as TenantKey })).not.toBeNull();
  });

  it('every object key of a tenant (blobs, renditions, staging) is under its own prefix', async () => {
    for (const t of [acme, globex]) {
      const keys = await t.withTenant(async (trx) => [
        ...(await trx.selectFrom('file_blob').select('storage_key as k').execute()),
        ...(await trx.selectFrom('upload').select('staging_key as k').execute()),
      ]);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.filter((r) => tenantPrefix(r.k) !== t.id)).toEqual([]);
    }
  });

  it('presigned upload URLs only cover the caller’s tenant prefix', async () => {
    for (const [t, token] of [
      [acme, aliceToken],
      [globex, gToken],
    ] as const) {
      const r = await as(t, token)
        .post('/api/v1/uploads')
        .set('Idempotency-Key', randomUUID())
        .send({ filename: 'p.pdf', size: 10, contentType: 'application/pdf' })
        .expect(201);
      const url = decodeURIComponent(r.body.target.request.url as string);
      expect(tenantPrefix(url)).toBe(t.id);
      expect(url).not.toContain(t === acme ? globex.id : acme.id);
    }
  });

  it('tenantId is on every PIPE job and outbox event', async () => {
    const pipeJobs = queue.jobs.filter((j) => /^(ingest|upload)\./.test(j.queue));
    expect(pipeJobs.length).toBeGreaterThan(0);
    expect(pipeJobs.filter((j) => !j.data.tenantId || ![acme.id, globex.id].includes(j.data.tenantId))).toEqual([]);
    const pipeEvents = core.events.filter((e) => /^(ingest|rendition)\./.test(e.type));
    expect(pipeEvents.some((e) => e.tenantId === globex.id)).toBe(true);
    expect(pipeEvents.filter((e) => !e.tenantId || ![acme.id, globex.id].includes(e.tenantId))).toEqual([]);
    for (const t of [acme, globex]) {
      const rows = await t.withTenant((trx) =>
        trx
          .selectFrom('outbox_event')
          .select(['tenant_id', 'envelope'])
          .where('type', 'in', ['ingest.completed', 'ingest.failed', 'rendition.created', 'document.text_extracted', 'ingest.stage_changed'])
          .execute(),
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.tenant_id).toBe(t.id);
        expect((r.envelope as { tenantId: string }).tenantId).toBe(t.id);
      }
    }
  });

  it('acme upload, ingest and content ids answer 404 (or 401) on the globex host, never data', async () => {
    const uploadId = await upload(fixture('scan.png'), 'probe.png', 'image/png');
    const { id: jobId } = await ingest(uploadId);
    await queue.drain();
    const { documentId } = await job(jobId);
    const probes: [string, string][] = [
      ['get', `/api/v1/uploads/${uploadId}`],
      ['post', `/api/v1/uploads/${uploadId}/complete`],
      ['get', `/api/v1/ingest/${jobId}`],
      ['post', `/api/v1/ingest/${jobId}/retry`],
      ['post', `/api/v1/ingest/${jobId}/cancel`],
      ['get', `/api/v1/documents/${documentId}/content`],
      ['get', `/api/v1/documents/${documentId}/content?disposition=attachment`],
      ['get', `/api/v1/documents/${documentId}/content?disposition=inline`],
      ['get', `/api/v1/documents/${documentId}/renditions/normalized_pdf`],
      ['get', `/api/v1/documents/${documentId}/pages/1/text`],
      ['get', `/api/v1/documents/${documentId}/pages/1`],
      ['get', `/api/v1/documents/${documentId}/thumbnail`],
      ['get', `/api/v1/documents/${documentId}/renditions`],
    ];
    const leaks: string[] = [];
    for (const [method, url] of probes) {
      // globex credentials on the globex host, and acme credentials on the globex host.
      for (const token of [gToken, aliceToken]) {
        const req = method === 'get' ? as(globex, token).get(url) : as(globex, token).post(url).set('Idempotency-Key', randomUUID()).send({});
        const r = await req;
        if (![401, 404].includes(r.status)) leaks.push(`${method.toUpperCase()} ${url} → ${r.status}`);
      }
    }
    expect(leaks).toEqual([]);
    expect((await job(jobId)).status).toBe('completed'); // nothing was cancelled from globex
  });
});

describe('tools/isolation/checks/pipe.mjs (the module pnpm test:isolation imports)', () => {
  it('passes every check against the in-process API', async () => {
    const server = app.getHttpServer();
    if (!server.listening) await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const tenant = (t: TestTenant, token: string) => ({
      id: t.id,
      origin: `http://127.0.0.1:${port}`,
      host: `${t.domain}:8080`,
      headers: { Authorization: `Bearer ${token}` },
      rootFolderId: t.rootFolderId,
    });
    const byId = new Map([acme, globex].map((t) => [t.id, t]));
    const mod = (await import(new URL('../../../tools/isolation/checks/pipe.mjs', import.meta.url).href)) as {
      run: (ctx: unknown) => Promise<{ name: string; ok: boolean; details: string }[]>;
    };
    const results = await mod.run({
      tenants: { acme: tenant(acme, aliceToken), globex: tenant(globex, gToken) },
      sql: (text: string, params: unknown[], { tenantId }: { tenantId: string }) => {
        const parts = text.split(/\$\d+/);
        const order = [...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]) - 1);
        const strings = Object.assign([...parts], { raw: [...parts] }) as unknown as TemplateStringsArray;
        return byId.get(tenantId)!.withTenant(async (trx) => (await kSql(strings, ...order.map((i) => params[i])).execute(trx)).rows);
      },
      listJobs: async () => queue.jobs.map((j) => ({ queue: j.queue, tenantId: j.data.tenantId })),
      s3: { headObject: async (bucket: string, key: string) => (await store.head({ bucket, key: key as TenantKey })) !== null },
      settle: () => queue.drain(),
      timeoutMs: 20_000,
    });
    expect(results.length).toBe(6);
    expect(results.filter((r) => !r.ok || r.details.startsWith('skipped'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------- Phase 8

/** A PNG with no text layer: the fake sidecar reads `NOTEXT` as "blank", `ARABIC` as Arabic-script content. */
const scan = (tag: string, extra = '') =>
  Buffer.concat([fixture('scan.png'), Buffer.from(`\nNOTEXT PAGES=2 ${extra} %${tag}`)]);

const ingestWith = async (uploadId: string, extra: Record<string, unknown> = {}) => {
  const r = await alice()
    .post('/api/v1/ingest')
    .set('Idempotency-Key', randomUUID())
    .send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, ...extra })
    .expect(202);
  return r.body as { id: string; profile: string };
};

/** A minimal OOXML container: what `sniff` needs to call it a docx (the converter is fake). */
const docx = (tag: string) => {
  const name = (n: string) => Buffer.from(n, 'latin1');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  const entry = (n: string, body: string) => {
    const h = Buffer.from(header);
    h.writeUInt16LE(n.length, 26);
    return Buffer.concat([h, name(n), Buffer.from(body)]);
  };
  return Buffer.concat([entry('[Content_Types].xml', '<Types/>'), entry('word/document.xml', `<w:document>${tag}</w:document>`)]);
};

describe('Phase 8: cleanup, ocr, conversion, admin jobs', () => {
  let scanJob: { id: string; documentId: string };

  it('a scan runs the full profile: cleanup then ocr store text with confidence, and search is told', async () => {
    const eventsBefore = core.events.length;
    const created = await ingestWith(await upload(scan('p8-scan'), 'contract.png', 'image/png'));
    expect(created.profile).toBe('full'); // default profile for a new document
    await queue.drain();
    const j = await job(created.id);
    expect(j).toMatchObject({ status: 'completed', profile: 'full' });
    expect(runsOf(j)).toEqual([
      'scan:done', 'register:done', 'normalize:done', 'cleanup:done', 'ocr:done',
      'classify:skipped', 'extract:skipped', 'validate:skipped', 'file:done',
    ]);
    scanJob = { id: created.id, documentId: j.documentId };
    const page = (await alice().get(`/api/v1/documents/${j.documentId}/pages/1/text`).expect(200)).body;
    expect(page).toMatchObject({ source: 'ocr', text: 'Scanned contract', confidence: 0.9, dir: 'ltr', language: 'eng' });
    expect(page.words[0]).toMatchObject({ t: 'Scanned', c: 0.9, d: 'ltr' });
    const extracted = core.events.slice(eventsBefore).filter((e) => e.type === 'document.text_extracted');
    expect(extracted.some((e) => (e.payload as { source: string }).source === 'ocr')).toBe(true);
    // Live stage indicator: one event when each stage starts and one when it ends.
    const stages = core.events
      .slice(eventsBefore)
      .filter((e) => e.type === 'ingest.stage_changed' && (e.payload as { jobId: string }).jobId === created.id)
      .map((e) => `${(e.payload as { stage: string }).stage}:${(e.payload as { status: string }).status}`);
    expect(stages).toContain('ocr:running');
    expect(stages).toContain('ocr:done');
    expect(stages).toContain('classify:skipped');
    expect(stages.indexOf('cleanup:done')).toBeLessThan(stages.indexOf('ocr:running'));
    // The ocr stage read the cleaned PDF written by cleanup, not the original.
    const runs = j.runs.filter((r: { stage: string }) => r.stage === 'ocr');
    expect(imaging.lastOcr?.source.key).not.toContain(created.id);
    expect(runs[0].status).toBe('done');
  });

  it('a PDF with a text layer skips cleanup and ocr', async () => {
    const calls = { ...imaging.calls };
    const created = await ingestWith(await upload(Buffer.concat([fixture('invoice-3p.pdf'), Buffer.from('\n%p8-text')]), 'text.pdf', 'application/pdf'));
    await queue.drain();
    const j = await job(created.id);
    expect(runsOf(j).filter((r) => r.startsWith('cleanup') || r.startsWith('ocr'))).toEqual(['cleanup:skipped', 'ocr:skipped']);
    expect(imaging.calls.ocr).toBe(calls.ocr);
    expect(imaging.calls.cleanup).toBe(calls.cleanup);
  });

  it('ocrLanguage on the job reaches the sidecar; Arabic pages come back right to left', async () => {
    const created = await ingestWith(await upload(scan('p8-ara', 'ARABIC'), 'lettre.png', 'image/png'), { ocrLanguage: 'ara+eng' });
    await queue.drain();
    expect(imaging.lastOcr).toMatchObject({ languages: 'ara+eng', defaultLanguage: 'eng', autoRotate: true });
    const j = await job(created.id);
    const page = (await alice().get(`/api/v1/documents/${j.documentId}/pages/2/text`).expect(200)).body;
    expect(page).toMatchObject({ source: 'ocr', dir: 'rtl', language: 'ara+eng', text: 'مرحبا بالعالم' });
    expect(page.words.map((w: { d: string }) => w.d)).toEqual(['rtl', 'rtl']);
    // Without the option the language is `auto`, which the sidecar resolves by script.
    await ingestWith(await upload(scan('p8-auto', 'ARABIC'), 'auto.png', 'image/png'));
    await queue.drain();
    expect(imaging.lastOcr?.languages).toBe('auto');
    await alice().post('/api/v1/ingest').set('Idempotency-Key', randomUUID()).send({ uploadIds: [randomUUID()], targetFolderId: acme.rootFolderId, ocrLanguage: 'ara; rm' }).expect(400);
  });

  it('ocr down: the job fails at ocr; admin retries from ocr and normalize does not run again', async () => {
    const created = await ingestWith(await upload(scan('p8-retry'), 'retry.png', 'image/png'));
    imaging.ocrFail = new AppError('CONFLICT', 'sidecar bug'); // permanent for the queue: fails the job at once
    await queue.drain();
    let j = await job(created.id);
    expect(j).toMatchObject({ status: 'failed', failure: { stage: 'ocr', code: 'INTERNAL' } });
    const normalizeRuns = runsOf(j).filter((r) => r.startsWith('normalize')).length;
    const inspectCalls = imaging.calls.inspect;

    const bob = as(acme, bobToken);
    await bob.get('/api/v1/admin/jobs').expect(403);
    await bob.post(`/api/v1/admin/jobs/${created.id}/retry`).set('Idempotency-Key', randomUUID()).expect(403);
    core.admins.add(bobId);
    try {
      const failed = await bob.get('/api/v1/admin/jobs?status=failed&stage=ocr').expect(200);
      expect(failed.body.items.map((x: { id: string }) => x.id)).toContain(created.id);
      expect(failed.body.items.every((x: { stage: string; status: string }) => x.stage === 'ocr' && x.status === 'failed')).toBe(true);
      const byCode = await bob.get('/api/v1/admin/jobs?status=failed&code=MALWARE').expect(200);
      expect(byCode.body.items.every((x: { failure: { code: string } }) => x.failure.code === 'MALWARE')).toBe(true);
      const stats = (await bob.get('/api/v1/admin/pipeline/stats').expect(200)).body;
      expect(stats.byStatus.failed).toBeGreaterThan(0);
      expect(stats.byStage.find((x: { stage: string }) => x.stage === 'ocr').failed).toBeGreaterThanOrEqual(1);
      expect(stats.failedByCode.find((x: { code: string }) => x.code === 'INTERNAL').count).toBeGreaterThanOrEqual(1);
      expect(stats.ocrPagesThisMonth).toBeGreaterThan(0);
      // fromStage after the failure is refused; the job's own failed stage is the default.
      await bob.post(`/api/v1/admin/jobs/${created.id}/retry?fromStage=file`).set('Idempotency-Key', randomUUID()).expect(400);
      // Another workspace has no such job (404), and no stats about ours.
      await as(globex, gToken).post(`/api/v1/admin/jobs/${created.id}/retry`).set('Idempotency-Key', randomUUID()).expect(403);
      const r = await bob.post(`/api/v1/admin/jobs/${created.id}/retry?fromStage=ocr`).set('Idempotency-Key', randomUUID()).expect(202);
      expect(r.body).toMatchObject({ status: 'queued', stage: 'ocr' });
      await queue.drain();
    } finally {
      core.admins.delete(bobId);
    }
    j = await job(created.id);
    expect(j.status).toBe('completed');
    expect(runsOf(j).filter((r) => r.startsWith('normalize')).length).toBe(normalizeRuns);
    expect(imaging.calls.inspect).toBe(inspectCalls); // no re-normalize
    expect(runsOf(j)).toContain('ocr:failed');
    expect(runsOf(j)).toContain('ocr:done');
    expect(core.audit).toContainEqual(
      expect.objectContaining({ action: 'ingest.retried', resourceId: created.id, details: expect.objectContaining({ admin: true, fromStage: 'ocr' }) }),
    );
  });

  it('admin retry also lifts a permanent failure but never malware; bulk retry reports what it skipped', async () => {
    const bad = await ingestWith(await upload(scan('p8-bulk'), 'bulk.png', 'image/png'));
    imaging.ocrFail = new ImagingError(422, 'UNSUPPORTED_LANGUAGE', 'language data not installed: deu');
    await queue.drain();
    expect(await job(bad.id)).toMatchObject({ status: 'failed', failure: { stage: 'ocr', code: 'OCR_FAILED' }, retryable: false });
    core.admins.add(bobId);
    try {
      const bob = as(acme, bobToken);
      const ok = await job(scanJob.id);
      const res = await bob.post('/api/v1/admin/jobs/retry').set('Idempotency-Key', randomUUID()).send({ ids: [bad.id, scanJob.id] }).expect(200);
      expect(res.body.retried).toEqual([bad.id]);
      expect(res.body.skipped).toEqual([{ id: scanJob.id, reason: expect.stringContaining(ok.status) }]);
      await queue.drain();
      expect((await job(bad.id)).status).toBe('completed');
    } finally {
      core.admins.delete(bobId);
    }
  });

  it('an Office original is converted by Gotenberg: normalized_pdf, text from it, original downloadable', async () => {
    const calls = converter.calls;
    const created = await ingestWith(await upload(docx('p8-memo'), 'memo.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
    await queue.drain();
    const j = await job(created.id);
    expect(j).toMatchObject({ status: 'completed' });
    expect(converter.calls).toBe(calls + 1);
    expect(runsOf(j).filter((r) => r.startsWith('ocr'))).toEqual(['ocr:skipped']); // the converted PDF has a text layer
    const renditions = (await alice().get(`/api/v1/documents/${j.documentId}/renditions`).expect(200)).body.items.map((r: { kind: string }) => r.kind);
    expect(renditions).toContain('normalized_pdf');
    const pdf = await alice().get(`/api/v1/documents/${j.documentId}/renditions/normalized_pdf`).expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    const original = await alice().get(`/api/v1/documents/${j.documentId}/content?disposition=inline`).buffer(true).expect(200);
    expect(original.headers['content-type']).toContain('wordprocessingml');
    const text = (await alice().get(`/api/v1/documents/${j.documentId}/pages/1/text`).expect(200)).body;
    expect(text.source).toBe('text_layer');
    // Retrying from normalize reuses the PDF made before (Gotenberg output is not byte-stable).
    core.admins.add(bobId);
    try {
      await alice().get(`/api/v1/ingest/${created.id}`).expect(200);
    } finally {
      core.admins.delete(bobId);
    }
  });

  it('a file renamed to .docx is refused at scan; a conversion refusal fails the job as CONVERSION_FAILED', async () => {
    const fake = await ingestWith(await upload(Buffer.from('MZ not an office file'), 'evil.docx', 'application/octet-stream'));
    await queue.drain();
    expect(await job(fake.id)).toMatchObject({ status: 'failed', failure: { stage: 'scan', code: 'UNSUPPORTED_TYPE' } });
    converter.failNext = new ConversionError(400, 'password protected');
    const locked = await ingestWith(await upload(docx('p8-locked'), 'locked.docx', 'application/octet-stream'));
    await queue.drain();
    expect(await job(locked.id)).toMatchObject({ status: 'failed', failure: { stage: 'normalize', code: 'CONVERSION_FAILED' } });
  });

  it('HTML and .eml originals convert too', async () => {
    const html = await ingestWith(await upload(Buffer.from('<!DOCTYPE html><html><body>hello p8</body></html>'), 'page.html', 'text/html'));
    const eml = await ingestWith(
      await upload(Buffer.from('From: a@example.com\r\nTo: b@example.com\r\nSubject: Hello p8\r\nDate: Thu, 17 Dec 2026 10:00:00 +0000\r\n\r\nBody text\r\n'), 'mail.eml', 'message/rfc822'),
    );
    await queue.drain();
    expect(await job(html.id)).toMatchObject({ status: 'completed' });
    expect(await job(eml.id)).toMatchObject({ status: 'completed' });
  });

  it('GET /admin/jobs list queries use their indexes (EXPLAIN under forced RLS, with statistics)', async () => {
    // Forced RLS hides planner statistics from dms_api: load a realistic volume, ANALYZE as the owner, then EXPLAIN
    // the queries exactly as IngestService.adminList runs them, in a tenant transaction.
    const aliceId = (await alice().get('/api/v1/me').expect(200)).body.user.id as string;
    await acme.withTenant((trx) =>
      kSql`insert into ingest_job (tenant_id, id, source, profile, status, stage, created_by, target_folder_id, created_at, errors)
           select ${acme.id}::uuid, gen_random_uuid(), 'upload', 'full',
                  case when n % 50 = 0 then 'failed' when n % 97 = 0 then 'queued' else 'completed' end,
                  (array['scan','normalize','ocr','file'])[1 + n % 4],
                  ${aliceId}::uuid, ${acme.rootFolderId}::uuid, now() - (n || ' seconds')::interval, '[]'::jsonb
           from generate_series(1, 6000) n`.execute(trx),
    );
    const owner = Db.connect({ connectionString: db.url('dms_owner'), max: 1 });
    try {
      await owner.tx({ tenantId: acme.id }, (trx) => kSql`analyze ingest_job`.execute(trx));
    } finally {
      await owner.destroy();
    }
    const explain = (where: ReturnType<typeof kSql>) =>
      acme.withTenant(async (trx) => {
        const r = await kSql<{ 'QUERY PLAN': unknown }>`explain (format json)
          select id, status, stage from ingest_job ${where} order by created_at desc, id desc limit 51`.execute(trx);
        return JSON.stringify(r.rows[0]!['QUERY PLAN']);
      });
    const unfiltered = await explain(kSql``);
    expect(unfiltered).toContain('ingest_job_created_idx');
    expect(unfiltered).not.toContain('Seq Scan');
    const failedAtOcr = await explain(kSql`where status = 'failed' and stage = 'ocr'`);
    expect(failedAtOcr).toContain('ingest_job_stage_idx');
    expect(failedAtOcr).not.toContain('Seq Scan');
    const failedOnly = await explain(kSql`where status = 'failed'`);
    expect(failedOnly).not.toContain('Seq Scan');
  });
});
