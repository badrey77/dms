/**
 * Loose ends (Testcontainers Postgres + test issuer, in-memory blobs and queue): re-extraction of stored text
 * (`POST /admin/text/reextract`, job `text.reextract`) and Arabic presentation forms in search (migration 0038).
 * The imaging sidecar is a fake that first returns what the old extractor did (presentation forms), then base letters.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import type {
  BarcodesResponse,
  CleanupRequest,
  CleanupResponse,
  InspectResponse,
  OcrRequest,
  OcrResponse,
  RenderRequest,
  RenderResponse,
  StageName,
  TextLayerRequest,
  TextLayerResponse,
  ToPdfResponse,
} from '@dms/contracts';
import {
  ContentService,
  ConversionError,
  ImagingError,
  INGEST_DLQ,
  PIPE_QUEUES,
  PipelineOrchestrator,
  TEXT_REEXTRACT,
  TextReextractService,
  type TextReextractStats,
  SearchIndexer,
  STAGE_QUEUES,
  type ConverterPort,
  type ImagingPort,
  type MalwareScanner,
} from '@dms/core';
import { PRESETS } from '@dms/domain/rights';
import { foldSearchText } from '@dms/domain/search-query';
import { sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { MemoryJobQueue, type ReceivedJob } from '@dms/queue';
import { MemoryBlobStore, type TenantKey } from '@dms/storage';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SSN = '123-45-6789';
const IBAN = 'FR7630006000011234567890189';
const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const OLD = '\uFE8D\uFEDF\uFEE8\uFEBA'; // النص in presentation forms
const NEW = 'النص';

/** A source containing `SCAN` has no text layer (it is OCR'd); the others have one page of text. */
class FakeImaging implements ImagingPort {
  fixed = false;
  readonly ocrLanguages: string[] = [];
  constructor(private readonly store: MemoryBlobStore) {}
  private async source(req: { source: { bucket: string; key: string } }) {
    const res = await this.store.get({ bucket: req.source.bucket, key: req.source.key as TenantKey });
    const parts: Buffer[] = [];
    for await (const c of res.body) parts.push(Buffer.from(c as Uint8Array));
    return Buffer.concat(parts);
  }
  private pagesOf(b: Buffer) {
    const m = /PAGES=(\d+)/.exec(b.toString('latin1'));
    return m ? Number(m[1]) : 2;
  }
  private async put(bucket: string, prefix: string, data: Buffer, contentType: string) {
    const h = sha(data);
    const key = `${prefix}/sha256/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}` as TenantKey;
    await this.store.put({ bucket, key }, data, { contentType, contentLength: data.length });
    return { key, sha256: h, bytes: data.length };
  }
  async inspect(req: { source: { bucket: string; key: string } }): Promise<InspectResponse> {
    const n = this.pagesOf(await this.source(req));
    return { format: 'pdf', pageCount: n, pages: Array.from({ length: n }, (_, i) => ({ pageNo: i + 1, widthPt: 595, heightPt: 842 })), engine: { name: 'fake', version: '1' } } as InspectResponse;
  }
  async render(req: RenderRequest): Promise<RenderResponse> {
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const pages = [];
    for (const p of req.pages ?? Array.from({ length: n }, (_, i) => i + 1)) {
      const out = await this.put(req.output.bucket, req.output.keyPrefix, Buffer.from(`RIFF-webp:${sha(src)}:${p}:${req.preset}`), 'image/webp');
      pages.push({ pageNo: p, ...out, widthPx: req.preset === 'thumb' ? 181 : 1240, heightPx: req.preset === 'thumb' ? 256 : 1754 });
    }
    return { pageCount: n, pages, engine: { name: 'fake', version: '1' } };
  }
  private word() {
    return this.fixed ? { t: NEW, d: 'rtl' as const } : { t: OLD };
  }
  async textLayer(req: TextLayerRequest): Promise<TextLayerResponse> {
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const scan = src.toString('latin1').includes('SCAN');
    const { t, d } = this.word() as { t: string; d?: 'rtl' };
    const pages = (req.pages ?? Array.from({ length: n }, (_, i) => i + 1)).map((p) => ({
      pageNo: p,
      hasTextLayer: !scan,
      text: scan ? '' : t,
      words: scan ? [] : [{ t, x: 0.1, y: 0.1, w: 0.2, h: 0.03, ...(d && { d }) }],
      truncated: false,
    }));
    return { format: 'pdf', pageCount: n, pages, engine: { name: 'fake', version: this.fixed ? '2' : '1' } };
  }
  async ocr(req: OcrRequest): Promise<OcrResponse> {
    this.ocrLanguages.push(req.languages!);
    expect((await this.source(req)).toString('latin1')).toContain('CLEANED');
    const n = this.pagesOf(await this.source(req));
    const { t } = this.word();
    const pages = (req.pages ?? Array.from({ length: n }, (_, i) => i + 1)).map((p) => ({
      pageNo: p, text: t, words: [{ t, x: 0.1, y: 0.1, w: 0.2, h: 0.03, c: 0.9, d: 'rtl' as const }], confidence: 0.9, dir: 'rtl' as const, language: 'ara+eng', script: 'Arabic', rotation: 0, lines: 1, truncated: false,
    }));
    return { pages, engine: { name: 'fake', version: this.fixed ? '2' : '1' } } as OcrResponse;
  }
  /** The "cleaned" copy: the same bytes plus a marker. */
  async cleanup(req: CleanupRequest): Promise<CleanupResponse> {
    const data = Buffer.concat([await this.source(req), Buffer.from(' CLEANED')]);
    const out = await this.put(req.output.bucket, req.output.keyPrefix, data, 'application/pdf');
    return { ...out, pageCount: 1, pages: [{ pageNo: 1, deskewDeg: 0 }], engine: { name: 'fake', version: '1' } } as CleanupResponse;
  }
  async barcodes(): Promise<BarcodesResponse> {
    throw new Error('not used');
  }
  async toPdf(): Promise<ToPdfResponse> {
    throw new Error('not used');
  }
  async redact(): Promise<never> {
    throw new Error('not used');
  }
}

const clean: MalwareScanner = { version: async () => 'fake', scan: async (chunks) => { for await (const _ of chunks) void _; return { infected: false }; } } as MalwareScanner;
const converter: ConverterPort = { toPdf: async () => { throw new ConversionError(500, 'not used'); } } as ConverterPort;

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
const store = new MemoryBlobStore();
const queue = new MemoryJobQueue();
const imaging = new FakeImaging(store);
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return { get: (u: string) => auth(http().get(u)), post: (u: string) => auth(http().post(u)), patch: (u: string) => auth(http().patch(u)), delete: (u: string) => auth(http().delete(u)) };
};
async function upload(who: string, data: Buffer, filename: string): Promise<string> {
  const created = await as(who).post('/api/v1/uploads').set('Idempotency-Key', randomUUID()).send({ filename, size: data.length, contentType: 'application/pdf' }).expect(201);
  expect((await store.executePresigned(created.body.target.request, data)).status).toBe(200);
  await as(who).post(`/api/v1/uploads/${created.body.id}/complete`).send({}).expect(200);
  return created.body.id as string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string) => createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY });
  acme = await mk('acme');
  globex = await mk('globex');
  const env = loadConfig({
    NODE_ENV: 'test', LOG_LEVEL: 'silent', METRICS_ENABLED: 'false', DATABASE_URL: db.url('dms_api'), DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'), KEYCLOAK_PUBLIC_URL: issuer.baseUrl, KEYCLOAK_INTERNAL_URL: issuer.baseUrl, SECRETS_KEY,
  });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { queue, blobStore: store, imaging, converter, scanner: clean } });
  await app.init();
  for (const q of PIPE_QUEUES) await queue.createQueue(q);
  const orchestrator = app.get(PipelineOrchestrator);
  await queue.work(INGEST_DLQ, async (j: ReceivedJob<{ jobId: string; stage: StageName }>) => orchestrator.deadLetter(j.tenantId!, j.payload));
  for (const def of Object.values(STAGE_QUEUES)) {
    await queue.work(def, async (j: ReceivedJob<{ jobId: string; stage: StageName }>) => {
      await orchestrator.handle({ tenantId: j.tenantId!, payload: j.payload, retryCount: j.retryCount, retryLimit: def.options.retryLimit ?? 0, traceparent: j.traceparent, signal: j.signal });
    });
  }
  for (const [who, name, slug] of [['alice', 'Alice Martin', 'acme'], ['bob', 'Bob Stone', 'acme'], ['gina', 'Gina Globex', 'globex']] as const) {
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email: `${who}@${slug}.test` });
    ids[who] = (await as(who, slug === 'acme' ? acme : globex).get('/api/v1/me').expect(200)).body.user.id;
  }
  await acme.grantOnRoot({ type: 'user', id: ids.alice! }, PRESETS.owner);
  await acme.grantOnRoot({ type: 'user', id: ids.bob! }, PRESETS.reader);
  await globex.grantOnRoot({ type: 'user', id: ids.gina! }, PRESETS.owner);
  await acme.assignRole(ids.alice!, 'admin');
  await globex.assignRole(ids.gina!, 'admin');
  await queue.work(TEXT_REEXTRACT, async (j) => {
    stats.push(await app.get(TextReextractService).run(j.tenantId!, j.id, j.payload));
  });
}, 300_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

const stats: TextReextractStats[] = [];
const reindex = (documentId: string) => acme.withTenant((trx) => app.get(SearchIndexer).indexDocument(trx, documentId, { forceText: true }));
const search = async (q: string) => (await as('alice').get(`/api/v1/search?q=${encodeURIComponent(q)}`).expect(200)).body as { items: { document: { id: string }; highlights: { snippet: string }[] }[] };
const pageText = async (doc: string) => (await as('alice').get(`/api/v1/documents/${doc}/pages/1/text`).expect(200)).body as { text: string; source: string; words: { t: string }[] };
const reextract = (body: object, who = 'alice', tenant?: TestTenant) => as(who, tenant ?? acme).post('/api/v1/admin/text/reextract').send(body);

async function newDocument(name: string, kind: 'TEXT' | 'SCAN', folderId = acme.rootFolderId): Promise<string> {
  const uploadId = await upload('alice', Buffer.from(`%PDF-1.7 ${kind} PAGES=1 ${name}`), `${name}.pdf`);
  const job = await as('alice').post('/api/v1/ingest').set('Idempotency-Key', randomUUID()).send({ uploadIds: [uploadId], targetFolderId: folderId, profile: kind === 'SCAN' ? 'full' : 'minimal' }).expect(202);
  await queue.drain();
  const done = (await as('alice').get(`/api/v1/ingest/${job.body.id}`).expect(200)).body;
  expect(done.status, JSON.stringify(done.failure)).toBe('completed');
  await reindex(done.documentId);
  return done.documentId as string;
}

describe('Arabic presentation forms (migration 0038)', () => {
  it('dms_fold mirrors foldSearchText', async () => {
    const samples = [OLD, '\uFEB3\uFEFC\uFEE1', '\uFEF5 \uFE70 \uFDF2', 'Résumé ﬁn x² ①', 'الإِيجَارِ ٢٥', ''];
    for (const s of samples) {
      const { rows } = await acme.withTenant((trx) => sql<{ f: string }>`select dms_fold(${s}) as f`.execute(trx));
      expect(rows[0]!.f, s).toBe(foldSearchText(s));
    }
  });
});

describe('re-extraction (POST /admin/text/reextract)', () => {
  let text = '';
  let scan = '';
  let filed = '';
  let folder = '';

  it('a page stored with presentation forms is found by ordinary letters', async () => {
    folder = (await as('alice').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Arabic' }).expect(201)).body.id;
    text = await newDocument('born-digital', 'TEXT');
    scan = await newDocument('scanned', 'SCAN', folder);
    filed = text;
    expect((await pageText(text)).text).toBe(OLD);
    expect((await pageText(scan))).toMatchObject({ source: 'ocr', text: OLD });
    const found = await search(NEW);
    expect(found.items.map((i) => i.document.id).sort()).toEqual([text, scan].sort());
    expect(found.items[0]!.highlights.some((h) => h.snippet.includes(OLD))).toBe(true);
  });

  it('needs admin.pipeline; unknown and foreign ids are 404; one queued job per tenant', async () => {
    await reextract({}, 'bob').expect(403);
    await reextract({ documentId: randomUUID() }).expect(404);
    await reextract({ folderId: randomUUID() }).expect(404);
    await reextract({ documentId: text }, 'gina', globex).expect(404);
    await reextract({ folderId: folder }, 'gina', globex).expect(404);
    await reextract({ folderId: folder, documentId: text }).expect(400);
  });

  it('one folder: the scan is OCR\'d again in its language, the rest is left alone', async () => {
    imaging.fixed = true;
    imaging.ocrLanguages.length = 0;
    const before = await acme.withTenant((trx) => trx.selectFrom('rendition').select(['id', 'produced_by', 'created_at', 'params_hash']).where('kind', '=', 'ocr_words').where('produced_by', '=', 'imaging/ocr').execute());
    const r = await reextract({ folderId: folder }).expect(202);
    expect(r.body.jobId).toBeTruthy();
    await reextract({}).expect(409);
    await queue.drain();
    expect(stats.at(-1)).toMatchObject({ documents: 1, pagesReplaced: 1, failed: 0 });
    expect(imaging.ocrLanguages).toEqual(['ara+eng']);
    expect(await pageText(scan)).toMatchObject({ source: 'ocr', text: NEW, words: [{ t: NEW }] });
    expect((await pageText(text)).text).toBe(OLD);
    // Same identity, producer and date (the monthly OCR meter does not move).
    const after = await acme.withTenant((trx) => trx.selectFrom('rendition').select(['id', 'produced_by', 'created_at', 'params_hash']).where('kind', '=', 'ocr_words').where('produced_by', '=', 'imaging/ocr').execute());
    expect(after).toHaveLength(before.length);
    expect(after[0]!.created_at).toEqual(before[0]!.created_at);
    expect(after[0]!.id).not.toBe(before[0]!.id);
  });

  it('the whole tenant: text replaced, events and audit recorded, filing unchanged; a second run changes nothing', async () => {
    const events = () => acme.withTenant(async (trx) => Number((await sql<{ n: string }>`select count(*) as n from outbox_event where type = 'document.text_extracted'`.execute(trx)).rows[0]!.n));
    const folderOf = () => acme.withTenant((trx) => trx.selectFrom('document').select('folder_id').where('id', '=', filed).executeTakeFirstOrThrow());
    const [n, where] = [await events(), await folderOf()];
    await reextract({}).expect(202);
    await queue.drain();
    expect(stats.at(-1)).toMatchObject({ documents: 2, pagesReplaced: 1, pagesUnchanged: 1 });
    expect((await pageText(text)).text).toBe(NEW);
    expect(await events()).toBe(n + 2);
    expect(await folderOf()).toEqual(where);
    await reindex(text);
    expect((await search(NEW)).items).toHaveLength(2);
    const actions = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('action', 'like', 'text.%').execute());
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['text.reextract_requested', 'text.reextracted']));
    await reextract({ documentId: text }).expect(202);
    await queue.drain();
    expect(stats.at(-1)).toMatchObject({ documents: 1, pagesReplaced: 0, pagesUnchanged: 1 });
  });

  it('skips redacted versions and trashed documents', async () => {
    imaging.fixed = false;
    await acme.withTenant((trx) =>
      sql`insert into redaction_run (tenant_id, id, document_id, version_id, version_no, revision, status, reason, requested_by, mark_ids, boxes)
          select d.tenant_id, gen_random_uuid(), d.id, d.current_version_id, 1, 1, 'failed', 'test', ${ids.alice!}::uuid, array[]::uuid[], '[]'::jsonb
            from document d where d.id = ${text}::uuid`.execute(trx),
    );
    await as('alice').delete(`/api/v1/documents/${scan}`).set('If-Match', (await as('alice').get(`/api/v1/documents/${scan}`).expect(200)).headers.etag!).expect(200);
    await reextract({}).expect(202);
    await queue.drain();
    expect(stats.at(-1)).toMatchObject({ documents: 0, pagesReplaced: 0, skippedRedacted: 1 });
    await reextract({ documentId: scan }).expect(404);
  });
});
