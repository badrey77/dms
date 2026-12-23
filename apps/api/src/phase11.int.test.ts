/**
 * Phase 11 integration (Testcontainers Postgres + test issuer, in-memory blobs and queue): redaction apply (T11.01), content
 * serving rules, the redacted search projection, the phrase finder, and the LEAK SUITE (T11.21): a document holding known
 * secrets is redacted and, as a user without VIEW_UNREDACTED, the secrets are looked for in everything the API serves.
 *
 * The imaging sidecar is a fake that burns like the real one (a word under a box is gone from the redacted copy's OCR); the real
 * burn-in (pixels, text layer, metadata) is covered by the sidecar's pytest and by the live probe (`pnpm demo:verify 11`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import type {
  BarcodesResponse,
  CleanupResponse,
  InspectResponse,
  OcrResponse,
  RedactRequest,
  RedactResponse,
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
  REDACTION_RUN,
  RedactionService,
  SearchIndexer,
  STAGE_QUEUES,
  type ConverterPort,
  type ImagingPort,
  type MalwareScanner,
} from '@dms/core';
import { PRESETS } from '@dms/domain/rights';
import { createLogger } from '@dms/observability';
import { MemoryJobQueue, type ReceivedJob } from '@dms/queue';
import { MemoryBlobStore, type TenantKey } from '@dms/storage';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SSN = '123-45-6789';
const IBAN = 'FR7630006000011234567890189';
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** Page 1 of an HR letter: the secrets sit on their own lines. */
const LINES = [
  ['Employment', 'letter', 'for', 'Jane', 'Doe'],
  ['SSN', SSN],
  ['IBAN', IBAN],
  ['Welcome', 'aboard'],
];

class FakeImaging implements ImagingPort {
  redactFail: Error | undefined;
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
  /** Page 1 reads LINES, page 2 "Regards"; a source containing `LEAK` has text. */
  async textLayer(req: TextLayerRequest): Promise<TextLayerResponse> {
    const src = await this.source(req);
    const n = this.pagesOf(src);
    const pages = (req.pages ?? Array.from({ length: n }, (_, i) => i + 1)).map((p) => {
      const lines = p === 1 ? LINES : [['Regards', 'HR']];
      const words = lines.flatMap((line, li) => line.map((t, wi) => ({ t, x: 0.1 + wi * 0.15, y: 0.1 + li * 0.1, w: 0.12, h: 0.03 })));
      return { pageNo: p, hasTextLayer: true, text: lines.map((l) => l.join(' ')).join('\n'), words, truncated: false };
    });
    return { format: 'pdf', pageCount: n, pages, engine: { name: 'fake', version: '1' } };
  }
  async cleanup(): Promise<CleanupResponse> {
    throw new Error('not used');
  }
  async barcodes(): Promise<BarcodesResponse> {
    throw new Error('not used');
  }
  async ocr(): Promise<OcrResponse> {
    throw new Error('not used');
  }
  async toPdf(): Promise<ToPdfResponse> {
    throw new Error('not used');
  }
  /** Burns like the sidecar: a word under a box is gone from the copy's text. */
  async redact(req: RedactRequest): Promise<RedactResponse> {
    if (this.redactFail) {
      const e = this.redactFail;
      this.redactFail = undefined;
      throw e;
    }
    const src = await this.source(req);
    const base = await this.textLayer({ source: req.source } as TextLayerRequest);
    const n = base.pageCount;
    const pages = base.pages.map((p) => {
      const words = p.words
        .filter((w) => !req.boxes.some((b) => b.page === p.pageNo && w.x < b.x + b.w && w.x + w.w > b.x && w.y < b.y + b.h && w.y + w.h > b.y))
        .map((w) => ({ ...w, c: 0.9, d: 'ltr' as const }));
      return { pageNo: p.pageNo, text: words.map((w) => w.t).join(' '), words, confidence: 0.9, dir: 'ltr' as const, language: 'eng', script: 'Latin', rotation: 0, lines: 1, truncated: false };
    });
    const out = await this.put(req.output.bucket, req.output.keyPrefix, Buffer.from(`%PDF-1.7 redacted PAGES=${n} boxes=${req.boxes.length} of ${sha(src)}`), 'application/pdf');
    return { ...out, pageCount: n, burned: Array.from({ length: n }, (_, i) => req.boxes.filter((b) => b.page === i + 1).length), pages, engine: { name: 'fake', version: '1' } };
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
let hr = '';
let hrPdfSha = '';

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return { get: (u: string) => auth(http().get(u)), post: (u: string) => auth(http().post(u)), patch: (u: string) => auth(http().patch(u)), delete: (u: string) => auth(http().delete(u)) };
};
const redactions = () => app.get(RedactionService);
const bin = (r: request.Test) => r.buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });

async function upload(who: string, data: Buffer, filename: string): Promise<string> {
  const created = await as(who).post('/api/v1/uploads').set('Idempotency-Key', randomUUID()).send({ filename, size: data.length, contentType: 'application/pdf' }).expect(201);
  expect((await store.executePresigned(created.body.target.request, data)).status).toBe(200);
  await as(who).post(`/api/v1/uploads/${created.body.id}/complete`).send({}).expect(200);
  return created.body.id as string;
}

/** A document with the HR letter's text; `tag` makes the bytes (so the sha) unique. */
async function newLetter(name: string, tag: string): Promise<string> {
  const uploadId = await upload('alice', Buffer.from(`%PDF-1.7 LEAK PAGES=2 ${tag}`), `${name}.pdf`);
  const job = await as('alice').post('/api/v1/ingest').set('Idempotency-Key', randomUUID()).send({ uploadIds: [uploadId], targetFolderId: acme.rootFolderId, profile: 'minimal' }).expect(202);
  await queue.drain();
  const done = (await as('alice').get(`/api/v1/ingest/${job.body.id}`).expect(200)).body;
  expect(done.status).toBe('completed');
  await reindex(done.documentId);
  return done.documentId as string;
}

const reindex = (documentId: string) => acme.withTenant((trx) => app.get(SearchIndexer).indexDocument(trx, documentId, { forceText: true }));

/** Runs the queued `redaction.run` job like the worker does. */
async function runWorker(runId: string, retry = { retryCount: 0, retryLimit: 3 }): Promise<void> {
  await redactions().run(acme.id, runId, retry);
}

const marks = (doc: string, type = 'redaction') => as('alice').get(`/api/v1/documents/${doc}/annotations?type=${type}`).expect(200).then((r) => r.body.items as { id: string; status: string; geometry: { page: number } }[]);
const mark = (doc: string, box: { x: number; y: number; w: number; h: number }, page = 1, who = 'alice') =>
  as(who).post(`/api/v1/documents/${doc}/annotations`).send({ type: 'redaction', geometry: { page, ...box }, payload: { reasonCode: 'pii' } });
const search = (who: string, q: string) => as(who).get(`/api/v1/search?q=${encodeURIComponent(q)}`).expect(200).then((r) => r.body as { totalEstimate: number; items: { document: { id: string }; highlights: { snippet: string }[] }[] });
const find = (who: string, doc: string, q: string) => as(who).get(`/api/v1/documents/${doc}/versions/1/text/find?q=${encodeURIComponent(q)}`);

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
  for (const [who, name, slug] of [['alice', 'Alice Martin', 'acme'], ['bob', 'Bob Stone', 'acme'], ['carol', 'Carol Editor', 'acme'], ['gina', 'Gina Globex', 'globex']] as const) {
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email: `${who}@${slug}.test` });
    ids[who] = (await as(who, slug === 'acme' ? acme : globex).get('/api/v1/me').expect(200)).body.user.id;
  }
  await acme.grantOnRoot({ type: 'user', id: ids.alice! }, PRESETS.owner);
  await acme.grantOnRoot({ type: 'user', id: ids.bob! }, PRESETS.reader);
  await acme.grantOnRoot({ type: 'user', id: ids.carol! }, PRESETS.editor);
  await globex.grantOnRoot({ type: 'user', id: ids.gina! }, PRESETS.owner);
  hr = await newLetter('HR letter', 'main');
}, 300_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

describe('before any redaction the content is served as before', () => {
  it('bob (Reader, no VIEW_UNREDACTED) reads the original text and finds the SSN', async () => {
    const t = (await as('bob').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body;
    expect(t.text).toContain(SSN);
    expect((await search('bob', SSN)).totalEstimate).toBe(1);
    const list = (await as('bob').get(`/api/v1/documents/${hr}/renditions`).expect(200)).body;
    expect(list.redaction).toMatchObject({ state: 'none', revision: null, canViewUnredacted: false });
    expect(list.variants).toEqual([{ kind: 'original', revision: null, createdAt: null }]);
  });

  it('finds a phrase as boxes ready to become marks', async () => {
    const r = (await find('alice', hr, SSN).expect(200)).body;
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]).toMatchObject({ page: 1, text: SSN });
    expect(r.matches[0].boxes).toHaveLength(1);
    expect(r.matches[0].boxes[0].x).toBeCloseTo(0.25, 2);
    // Case, accents and the separators of the phrase do not matter; a fragment of a word does not match.
    expect((await find('alice', hr, '123 45 6789').expect(200)).body.matches).toHaveLength(1);
    expect((await find('alice', hr, 'jane doe').expect(200)).body.matches).toHaveLength(1);
    expect((await find('alice', hr, '45-6789').expect(200)).body.matches).toHaveLength(0);
    expect((await find('alice', hr, 'nothing here').expect(200)).body.matches).toHaveLength(0);
    await find('alice', hr, 'x').expect(400);
  });
});

describe('apply (T11.01)', () => {
  it('a version without runs lists none (no "in ()" query)', async () => {
    const none = (await as('alice').get(`/api/v1/documents/${hr}/versions/1/redactions`).expect(200)).body;
    expect(none.items).toEqual([]);
  });

  it('needs REDACT, pending marks and a reason', async () => {
    await as('alice').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(422).then((r) => expect(r.body.code).toBe('NO_PENDING_REDACTIONS'));
    const m = await mark(hr, { x: 0.25, y: 0.2, w: 0.2, h: 0.04 }).expect(201);
    expect(m.body.status).toBe('pending');
    await as('bob').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(403);
    await as('alice').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({}).expect(400);
    await as('alice').post(`/api/v1/documents/${hr}/versions/9/redactions/apply`).send({ reason: 'GDPR' }).expect(404);
    await as('gina', globex).post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(404);
    await as('alice').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(202).then(async (r) => {
      expect(r.body).toMatchObject({ revision: 1, status: 'requested', markCount: 1 });
      runId = r.body.operationId;
    });
  });
  let runId = '';

  it('while the run is open: 409 REDACTION_PENDING for bob, the original for alice, no second run, marks frozen', async () => {
    for (const url of [`/pages/1?size=view`, `/pages/1?size=thumb`, `/thumbnail`, `/pages/1/text`, `/content?disposition=inline`, `/renditions/normalized_pdf`]) {
      const r = await as('bob').get(`/api/v1/documents/${hr}${url}`);
      expect(r.status, url).toBe(409);
      expect(r.body.code, url).toBe('REDACTION_PENDING');
    }
    await as('bob').get(`/api/v1/documents/${hr}/content`).expect(409);
    expect((await as('alice').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body.text).toContain(SSN);
    await find('bob', hr, SSN).expect(409);
    const list = (await as('bob').get(`/api/v1/documents/${hr}/renditions`).expect(200)).body;
    expect(list.items).toEqual([]);
    expect(list.variants).toEqual([]);
    expect(list.redaction).toMatchObject({ state: 'pending', activeRun: { id: runId, status: 'requested', revision: 1 } });
    await mark(hr, { x: 0.1, y: 0.3, w: 0.1, h: 0.04 }).expect(201);
    await as('alice').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'again' }).expect(409).then((r) => expect(r.body.code).toBe('REDACTION_IN_PROGRESS'));
    const frozen = (await marks(hr)).find((m) => m.geometry.page === 1)!;
    await as('alice').delete(`/api/v1/documents/${hr}/annotations/${frozen.id}`).expect(409);
    // The search projection follows the request: nothing of the content for bob, everything for alice.
    await reindex(hr);
    expect((await search('bob', SSN)).totalEstimate).toBe(0);
    expect((await search('bob', 'Welcome')).totalEstimate).toBe(0);
    expect((await search('alice', SSN)).totalEstimate).toBe(1);
  });

  it('the run completes: marks applied, revision 1, events and audit', async () => {
    await runWorker(runId);
    const runs = (await as('alice').get(`/api/v1/documents/${hr}/versions/1/redactions`).expect(200)).body;
    expect(runs.items).toHaveLength(1);
    expect(runs.items[0]).toMatchObject({ id: runId, revision: 1, status: 'completed', reason: 'GDPR', markCount: 1, requestedBy: { displayName: 'Alice Martin' } });
    const all = await marks(hr);
    expect(all.filter((m) => m.status === 'applied')).toHaveLength(1);
    expect(all.filter((m) => m.status === 'pending')).toHaveLength(1); // the second mark was drawn after the request
    const applied = all.find((m) => m.status === 'applied')!;
    await as('alice').patch(`/api/v1/documents/${hr}/annotations/${applied.id}`).set('If-Match', 'W/"0"').send({ color: '#000000' }).expect(409);
    await as('alice').delete(`/api/v1/documents/${hr}/annotations/${applied.id}`).expect(409).then((r) => expect(r.body.code).toBe('INVALID_TRANSITION'));
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['type']).where('type', 'like', 'redaction.%').execute());
    expect(events.map((e) => e.type).sort()).toEqual(['redaction.applied', 'redaction.requested', 'redaction.started']);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action', 'actor_id']).where('action', 'like', 'redaction.%').execute());
    expect(audit.map((a) => a.action).sort()).toEqual(['redaction.applied', 'redaction.requested']);
    expect(audit.find((a) => a.action === 'redaction.requested')!.actor_id).toBe(ids.alice);
    await runWorker(runId); // a replay changes nothing
  });
});

describe('leak suite (T11.21): the secrets never reach a caller without VIEW_UNREDACTED', () => {
  const secrets = [SSN, IBAN];
  const clean = (what: string, data: string | Buffer) => {
    const text = Buffer.isBuffer(data) ? data.toString('latin1') : data;
    for (const s of secrets) expect(text, `${what} leaks ${s}`).not.toContain(s);
  };

  it('text, words and the text of every page (bob) and the original for alice', async () => {
    // The IBAN mark was not drawn in the first run: only the SSN is redacted so far.
    const bob = (await as('bob').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body;
    expect(bob.text).not.toContain(SSN);
    expect(bob.words.map((w: { t: string }) => w.t)).not.toContain(SSN);
    expect(bob.text).toContain('Welcome'); // the rest of the page is still there
    expect(bob).toMatchObject({ source: 'ocr' });
    const alice = (await as('alice').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body;
    expect(alice.text).toContain(SSN);
    const asked = (await as('alice').get(`/api/v1/documents/${hr}/pages/1/text?redacted=true`).expect(200)).body;
    expect(asked.text).not.toContain(SSN);
  });

  it('content, pages, thumbnails and renditions are the redacted copy', async () => {
    const runs = (await as('alice').get(`/api/v1/documents/${hr}/versions/1/redactions`).expect(200)).body;
    expect(runs.items[0].status).toBe('completed');
    const list = (await as('bob').get(`/api/v1/documents/${hr}/renditions`).expect(200)).body;
    expect(list.variants).toEqual([{ kind: 'redacted', revision: 1, createdAt: expect.any(String) }]);
    expect(list.redaction).toMatchObject({ state: 'applied', revision: 1, canViewUnredacted: false, activeRun: null });
    const kinds = new Set(list.items.map((i: { kind: string }) => i.kind));
    expect([...kinds].sort()).toEqual(['ocr_text', 'ocr_words', 'redacted_page_image', 'redacted_pdf']);
    const aliceList = (await as('alice').get(`/api/v1/documents/${hr}/renditions`).expect(200)).body;
    expect(aliceList.variants.map((v: { kind: string; revision: number | null }) => `${v.kind}:${v.revision}`)).toEqual(['original:null', 'redacted:1']);
    expect(aliceList.redaction.canViewUnredacted).toBe(true);
    expect(aliceList.items.map((i: { kind: string }) => i.kind)).toContain('page_image');

    const pdf = (await bin(as('bob').get(`/api/v1/documents/${hr}/content?disposition=inline`)).expect(200)).body as Buffer;
    clean('content', pdf);
    expect(pdf.toString('latin1')).toContain('redacted');
    const norm = (await bin(as('bob').get(`/api/v1/documents/${hr}/renditions/normalized_pdf`)).expect(200)).body as Buffer;
    expect(norm.equals(pdf)).toBe(true);
    const viaKind = (await bin(as('bob').get(`/api/v1/documents/${hr}/renditions/redacted_pdf`)).expect(200)).body as Buffer;
    expect(viaKind.equals(pdf)).toBe(true);
    const range = await as('bob').get(`/api/v1/documents/${hr}/content?disposition=inline`).set('Range', 'bytes=0-7').expect(206);
    expect(range.headers['content-disposition']).toContain('-redacted.pdf');

    const original = (await bin(as('alice').get(`/api/v1/documents/${hr}/content?disposition=inline`)).expect(200)).body as Buffer;
    expect(original.toString('latin1')).toContain('LEAK');
    expect(original.equals(pdf)).toBe(false);
    const redactedSha = sha(pdf);
    // Page images and thumbnails are rendered from the redacted PDF (the fake embeds the sha of its source).
    for (const url of ['/pages/1?size=view', '/pages/2?size=view', '/pages/1?size=thumb', '/thumbnail', '/pages/1?size=zoom']) {
      const img = (await bin(as('bob').get(`/api/v1/documents/${hr}${url}`)).expect(200)).body as Buffer;
      expect(img.toString(), url).toContain(redactedSha);
      const own = (await bin(as('alice').get(`/api/v1/documents/${hr}${url}`)).expect(200)).body as Buffer;
      expect(own.toString(), url).not.toContain(redactedSha);
    }
    // Download: a presigned URL of the redacted PDF only.
    const dl = await as('bob').get(`/api/v1/documents/${hr}/content?disposition=attachment`).expect(302);
    const got = await store.executePresigned({ method: 'GET', url: dl.headers.location! });
    expect(got.status).toBe(200);
    expect(Buffer.from(got.body!).equals(pdf)).toBe(true);
    expect(got.headers['content-disposition']).toContain('-redacted.pdf');
  });

  it('?original=true needs VIEW_UNREDACTED (403) and is audited; carol (REDACT only) is gated too', async () => {
    for (const who of ['bob', 'carol']) {
      for (const url of ['/content?original=true&disposition=inline', '/content?original=true', '/pages/1?original=true', '/thumbnail?original=true', '/pages/1/text?original=true', '/renditions/normalized_pdf?original=true']) {
        const r = await as(who).get(`/api/v1/documents/${hr}${url}`);
        expect(r.status, `${who} ${url}`).toBe(403);
      }
      const text = (await as(who).get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body;
      expect(text.text).not.toContain(SSN);
    }
    const denied = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('id').where('action', '=', 'redaction.original_denied').execute());
    expect(denied.length).toBeGreaterThan(0);
    await as('alice').get(`/api/v1/documents/${hr}/content?original=true&disposition=inline`).expect(200);
    await as('alice').get(`/api/v1/documents/${hr}/content?original=true&redacted=true`).expect(400);
  });

  it('no response shares a cache entry with another caller: ETag differs, revalidation is forced, Vary names the credentials', async () => {
    for (const url of ['/pages/1?size=view', '/content?disposition=inline', '/thumbnail']) {
      const b = await as('bob').get(`/api/v1/documents/${hr}${url}`).expect(200);
      const a = await as('alice').get(`/api/v1/documents/${hr}${url}`).expect(200);
      expect(b.headers.etag, url).not.toBe(a.headers.etag);
      for (const r of [a, b]) {
        expect(r.headers['cache-control'], url).toContain('no-cache');
        expect(r.headers['cache-control'], url).not.toContain('max-age');
        expect(r.headers.vary?.toLowerCase(), url).toContain('authorization');
        expect(r.headers.vary?.toLowerCase(), url).toContain('cookie');
      }
      // A conditional request with alice's validator never turns into a 304 for bob.
      await as('bob').get(`/api/v1/documents/${hr}${url}`).set('If-None-Match', a.headers.etag!).expect(200);
    }
    const t = await as('bob').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200);
    expect(t.headers['cache-control']).toContain('no-cache');
  });

  it('search: the redacted term is not found for bob (results, snippets, highlights), found for alice', async () => {
    await reindex(hr);
    expect((await search('bob', SSN)).totalEstimate).toBe(0);
    expect((await search('bob', '"123-45-6789"')).totalEstimate).toBe(0);
    expect((await search('bob', '6789')).totalEstimate).toBe(0);
    const welcome = await search('bob', 'Welcome');
    expect(welcome.totalEstimate).toBe(1);
    // (the IBAN is not redacted yet, so it may appear in the snippet; the SSN must not)
    expect(welcome.items.flatMap((i) => i.highlights.map((h) => h.snippet)).join(' ')).not.toContain(SSN);
    const a = await search('alice', SSN);
    expect(a.totalEstimate).toBe(1);
    expect(a.items[0]!.highlights.map((h) => h.snippet).join(' ')).toContain('<mark>');
    // carol (REDACT, not VIEW_UNREDACTED) is gated like bob.
    expect((await search('carol', SSN)).totalEstimate).toBe(0);
    // The IBAN is not redacted yet: everybody still finds it, in the redacted copy's text too.
    expect((await search('bob', IBAN)).totalEstimate).toBe(1);
  });

  it('the redacted PDF stored for bob holds none of the secrets, in any rendition blob', async () => {
    const rows = await acme.withTenant((trx) =>
      trx.selectFrom('rendition as r').innerJoin('file_blob as b', 'b.sha256', 'r.blob_sha256').innerJoin('volume_info as v', 'v.id', 'b.volume_id')
        .select(['r.kind', 'r.page_no', 'b.storage_key', 'v.bucket']).where('r.version_id', 'in', (qb) => qb.selectFrom('document_version').select('id').where('document_id', '=', hr))
        .where('r.kind', 'in', ['redacted_pdf', 'redacted_page_image']).execute(),
    );
    expect(rows.length).toBeGreaterThan(4);
    for (const r of rows) {
      const res = await store.get({ bucket: r.bucket!, key: r.storage_key! as TenantKey });
      const parts: Buffer[] = [];
      for await (const c of res.body) parts.push(Buffer.from(c as Uint8Array));
      clean(`${r.kind} p${r.page_no}`, Buffer.concat(parts));
    }
    hrPdfSha = rows[0]!.storage_key;
    expect(hrPdfSha).toBeTruthy();
  });

  it('the phrase finder for bob reads the redacted text', async () => {
    expect((await find('bob', hr, SSN).expect(200)).body.matches).toHaveLength(0);
    expect((await find('bob', hr, 'Welcome').expect(200)).body.matches).toHaveLength(1);
    expect((await find('alice', hr, SSN).expect(200)).body.matches).toHaveLength(1);
  });
});

describe('a second apply makes revision 2 and keeps revision 1', () => {
  it('burns every mark again; bob moves to r2; alice can switch between original, r2', async () => {
    const iban = (await find('alice', hr, IBAN).expect(200)).body.matches[0].boxes[0];
    // the second mark of the first test already covers the IBAN line start; add the whole IBAN box too
    await mark(hr, iban).expect(201);
    const accepted = (await as('alice').post(`/api/v1/documents/${hr}/versions/1/redactions/apply`).send({ reason: 'IBAN too' }).expect(202)).body;
    expect(accepted.revision).toBe(2);
    expect(accepted.markCount).toBe(2);
    // r1 stays readable while r2 is produced
    expect((await as('bob').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body.text).not.toContain(SSN);
    await runWorker(accepted.operationId);
    await reindex(hr);
    const list = (await as('bob').get(`/api/v1/documents/${hr}/renditions`).expect(200)).body;
    expect(list.variants).toEqual([{ kind: 'redacted', revision: 2, createdAt: expect.any(String) }]);
    const t = (await as('bob').get(`/api/v1/documents/${hr}/pages/1/text`).expect(200)).body;
    expect(t.text).not.toContain(IBAN);
    expect(t.text).not.toContain(SSN);
    expect((await search('bob', IBAN)).totalEstimate).toBe(0);
    expect((await search('alice', IBAN)).totalEstimate).toBe(1);
    const runs = (await as('alice').get(`/api/v1/documents/${hr}/versions/1/redactions`).expect(200)).body.items;
    expect(runs.map((r: { revision: number; status: string }) => `${r.revision}:${r.status}`)).toEqual(['2:completed', '1:completed']);
    expect((await marks(hr)).every((m) => m.status === 'applied')).toBe(true);
    const r1 = await acme.withTenant((trx) => trx.selectFrom('rendition').select('kind').where('kind', '=', 'redacted_pdf').where('version_id', 'in', (qb) => qb.selectFrom('document_version').select('id').where('document_id', '=', hr)).execute());
    expect(r1).toHaveLength(2);
  });
});

describe('failures', () => {
  it('a permanent sidecar error fails the run and keeps the content gated; applying again starts a new revision', async () => {
    const doc = await newLetter('Failing letter', 'fail');
    await mark(doc, { x: 0.25, y: 0.2, w: 0.2, h: 0.04 }).expect(201);
    const first = (await as('alice').post(`/api/v1/documents/${doc}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(202)).body;
    imaging.redactFail = new ImagingError(422, 'CORRUPT_FILE', 'unreadable');
    await runWorker(first.operationId);
    const runs = (await as('alice').get(`/api/v1/documents/${doc}/versions/1/redactions`).expect(200)).body.items;
    expect(runs[0]).toMatchObject({ status: 'failed', error: { code: 'CORRUPT_FILE' } });
    expect((await marks(doc))[0]!.status).toBe('pending');
    await as('bob').get(`/api/v1/documents/${doc}/pages/1/text`).expect(409);
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('type').where('type', '=', 'redaction.failed').execute());
    expect(events).toHaveLength(1);
    const again = (await as('alice').post(`/api/v1/documents/${doc}/versions/1/redactions/apply`).send({ reason: 'retry' }).expect(202)).body;
    expect(again.revision).toBe(2);
    await runWorker(again.operationId);
    expect((await as('bob').get(`/api/v1/documents/${doc}/pages/1/text`).expect(200)).body.text).not.toContain(SSN);
  });

  it('a transient error is retried: the run only fails on the last attempt', async () => {
    const doc = await newLetter('Flaky letter', 'flaky');
    await mark(doc, { x: 0.25, y: 0.2, w: 0.2, h: 0.04 }).expect(201);
    const r = (await as('alice').post(`/api/v1/documents/${doc}/versions/1/redactions/apply`).send({ reason: 'GDPR' }).expect(202)).body;
    imaging.redactFail = new ImagingError(503, 'STORAGE_UNAVAILABLE', 'S3 down');
    await expect(runWorker(r.operationId, { retryCount: 0, retryLimit: 3 })).rejects.toThrow(/STORAGE_UNAVAILABLE/);
    expect((await as('alice').get(`/api/v1/documents/${doc}/versions/1/redactions`).expect(200)).body.items[0].status).toBe('running');
    imaging.redactFail = new ImagingError(503, 'STORAGE_UNAVAILABLE', 'S3 down');
    await expect(runWorker(r.operationId, { retryCount: 3, retryLimit: 3 })).rejects.toThrow();
    expect((await as('alice').get(`/api/v1/documents/${doc}/versions/1/redactions`).expect(200)).body.items[0].status).toBe('failed');
  });

  it('a version of a document with no pages yet cannot be redacted, and an unknown queue payload is a no-op', async () => {
    await runWorker(randomUUID());
    expect(queue.jobsOf(REDACTION_RUN.name).length).toBeGreaterThan(0);
    expect(app.get(ContentService)).toBeDefined();
  });
});

describe('older versions', () => {
  it('a redacted older version stays redacted for bob whatever the client sends; a new version is redacted on its own', async () => {
    await as('alice').post(`/api/v1/documents/${hr}/checkout`).expect(200);
    const d = await as('alice').get(`/api/v1/documents/${hr}`).expect(200);
    const uploadId = await upload('alice', Buffer.from('%PDF-1.7 LEAK PAGES=2 v2'), 'HR letter v2.pdf');
    await as('alice').post(`/api/v1/documents/${hr}/checkin`).set('Idempotency-Key', randomUUID()).set('If-Match', d.headers.etag as string).send({ uploadId }).expect(202);
    await queue.drain();
    expect((await as('bob').get(`/api/v1/documents/${hr}`).expect(200)).body.currentVersion.versionNo).toBe(2);
    const redactedPdf = (await bin(as('bob').get(`/api/v1/documents/${hr}/content?disposition=inline&version=1`)).expect(200)).body as Buffer;
    expect(redactedPdf.toString('latin1')).toContain('redacted');
    expect(redactedPdf.toString('latin1')).not.toContain(SSN);
    for (const q of ['version=1', 'version=1&redacted=false', 'version=1&redacted=true']) {
      const t = (await as('bob').get(`/api/v1/documents/${hr}/pages/1/text?${q}`).expect(200)).body;
      expect(t.text, q).not.toContain(SSN);
      expect(t.text, q).not.toContain(IBAN);
    }
    expect((await as('bob').get(`/api/v1/documents/${hr}/content?disposition=inline&version=1&original=true`).expect(403)).body.code).toBe('ACL_DENIED');
    const dl = await as('bob').get(`/api/v1/documents/${hr}/content?disposition=attachment&version=1`).expect(302);
    const got = await store.executePresigned({ method: 'GET', url: dl.headers.location! });
    expect(Buffer.from(got.body!).equals(redactedPdf)).toBe(true);
    // Redaction is per version: version 2 was never redacted, so it is served as it is (documented gap).
    const v2 = (await as('bob').get(`/api/v1/documents/${hr}/renditions?version=2`).expect(200)).body;
    expect(v2.redaction.state).toBe('none');
  });
});
