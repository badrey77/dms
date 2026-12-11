import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ImagingFormat, PageText, TextLayerPage } from '@dms/contracts';
import { DocumentTextExtracted, createEvent } from '@dms/contracts/events';
import type { Tx } from '@dms/db';
import { TenantKeys, type BlobStore, type TenantKey } from '@dms/storage';
import { AppError } from '../platform/errors.js';
import { ContentService, type RenditionIdentity } from './content.service.js';
import { IMAGING_PORT, type CallOptions, type ImagingPort } from './imaging.client.js';
import { PIPE_EVENTS_PORT, type PipeEventsPort } from './ports.js';
import { RenditionService, type StoredBlobRef, type TxRunner } from './rendition.service.js';
import {
  JSON_UTF8,
  PDF,
  TEXT_LAYER_FORMAT_VERSION,
  TEXT_LAYER_PARAMS_HASH,
  TEXT_PLAIN,
} from './renditions.js';
import { BLOB_STORE } from './tokens.js';
import { VolumeRegistry, type VolumeInfo } from './volume-registry.js';

/** Pages per sidecar call (the sidecar accepts up to 200; 100 keeps each response a few MB at most). */
export const TEXT_LAYER_BATCH = 100;
/** Parallel blob writes when storing a document's text. */
const STORE_CONCURRENCY = 8;

/** The `ocr_words` blob (JSON, deterministic key order): everything `GET …/pages/{n}/text` returns but `text`. */
export interface StoredWords {
  v: number;
  source: 'text_layer' | 'ocr';
  confidence: number | null;
  truncated: boolean;
  words: { t: string; x: number; y: number; w: number; h: number; c?: number }[];
}

/** One page's text blobs, written to the derived volume and not yet recorded. */
export interface StoredPageText {
  pageNo: number;
  hasText: boolean;
  text: { sha256: string; key: string; bytes: number };
  words: { sha256: string; key: string; bytes: number };
}

export interface TextLayerResult {
  pages: TextLayerPage[];
  engine: string;
}

/**
 * Page text (T3.21, D-15): the PDF text layer, stored per page as two renditions on the derived volume:
 * `ocr_text` (UTF-8 plain text, also `page.text_blob_sha256`, the one place search reads page text from, §3.3)
 * and `ocr_words` (JSON word boxes normalised 0..1). Both share {@link TEXT_LAYER_PARAMS_HASH}; every page gets
 * both, also when it has no text (so "extracted, empty" differs from "not extracted"), but only pages with
 * text get the page pointer. Blobs are content-addressed and rows insert-if-absent: re-runs write nothing.
 */
@Injectable()
export class TextLayerService {
  constructor(
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
  ) {}

  /**
   * The text layer of `pages` (default: all) through the sidecar, in batches. Raster formats have none: they
   * get empty pages without a sidecar call (OCR is Phase 8).
   */
  async extract(
    source: { bucket: string; key: string },
    format: ImagingFormat | 'other',
    pageCount: number,
    opts: CallOptions & { pages?: number[]; engine?: string } = {},
  ): Promise<TextLayerResult> {
    const wanted = opts.pages ?? Array.from({ length: pageCount }, (_, i) => i + 1);
    if (format !== 'pdf') {
      return {
        pages: wanted.map((pageNo) => ({
          pageNo,
          hasTextLayer: false,
          text: '',
          words: [],
          truncated: false,
        })),
        engine: opts.engine ?? 'none',
      };
    }
    const call: CallOptions = {
      ...(opts.traceparent && { traceparent: opts.traceparent }),
      ...(opts.signal && { signal: opts.signal }),
    };
    const pages: TextLayerPage[] = [];
    let engine = opts.engine ?? 'none';
    for (let i = 0; i < wanted.length; i += TEXT_LAYER_BATCH) {
      const res = await this.imaging.textLayer(
        { source, pages: wanted.slice(i, i + TEXT_LAYER_BATCH) },
        call,
      );
      pages.push(...res.pages);
      engine = res.engine.version;
    }
    return { pages, engine };
  }

  /** Writes each page's two blobs to the derived volume (content-addressed; existing objects are skipped). */
  async storeBlobs(
    derived: VolumeInfo,
    tenantId: string,
    pages: TextLayerPage[],
  ): Promise<StoredPageText[]> {
    const keys = new TenantKeys(tenantId, derived.prefix ? { volumePrefix: derived.prefix } : {});
    const written = new Map<string, Promise<void>>();
    const put = (data: Buffer, contentType: string) => {
      const sha256 = createHash('sha256').update(data).digest('hex');
      const key = keys.blob(sha256);
      if (!written.has(sha256)) {
        written.set(
          sha256,
          (async () => {
            if (await this.store.head({ bucket: derived.bucket, key })) return;
            await this.store.put({ bucket: derived.bucket, key }, data, {
              contentType,
              contentLength: data.length,
            });
          })(),
        );
      }
      return { sha256, key: key as string, bytes: data.length };
    };
    const out: StoredPageText[] = [];
    for (let i = 0; i < pages.length; i += STORE_CONCURRENCY) {
      const batch = pages.slice(i, i + STORE_CONCURRENCY).map((p) => ({
        pageNo: p.pageNo,
        hasText: p.text.length > 0,
        text: put(Buffer.from(p.text, 'utf8'), TEXT_PLAIN),
        words: put(Buffer.from(wordsJson(p), 'utf8'), JSON_UTF8),
      }));
      await Promise.all([...written.values()]);
      out.push(...batch);
    }
    return out;
  }

  /**
   * Records the stored text (in the caller's transaction): blobs, `ocr_text` + `ocr_words` renditions and the
   * page pointers. Returns the pages whose renditions this call created (empty on a replay).
   */
  async record(
    trx: Tx,
    tenantId: string,
    derived: VolumeInfo,
    versionId: string,
    stored: StoredPageText[],
    engine: string,
  ): Promise<number[]> {
    if (stored.length === 0) return [];
    await this.content.registerBlobs(
      trx,
      tenantId,
      stored.flatMap((p) => [
        blobRow(derived, p.text, TEXT_PLAIN),
        blobRow(derived, p.words, JSON_UTF8),
      ]),
    );
    const created = await this.content.addRenditions(
      trx,
      tenantId,
      stored.flatMap((p) => [
        renditionRow(versionId, p.pageNo, 'ocr_text', p.text, TEXT_PLAIN, engine),
        renditionRow(versionId, p.pageNo, 'ocr_words', p.words, JSON_UTF8, engine),
      ]),
    );
    for (const p of stored)
      if (p.hasText) await this.content.setPageText(trx, versionId, p.pageNo, p.text.sha256);
    return created
      .filter((c) => c.kind === 'ocr_words' && c.pageNo !== null)
      .map((c) => c.pageNo as number)
      .sort((a, b) => a - b);
  }

  /** `document.text_extracted` (§3.4) for pages this run recorded; `pageNos` keeps those with text. */
  async emitExtracted(
    trx: Tx,
    e: {
      tenantId: string;
      userId: string;
      documentId: string | null;
      versionId: string;
      pageCount: number;
      created: number[];
      stored: StoredPageText[];
    },
  ): Promise<void> {
    if (e.created.length === 0) return;
    const created = new Set(e.created);
    await this.events.emit(
      trx,
      createEvent(DocumentTextExtracted, {
        tenantId: e.tenantId,
        actor: { type: 'system', id: null, onBehalfOf: e.userId },
        aggregateId: e.versionId,
        ...(e.documentId && { documentId: e.documentId }),
        payload: {
          versionId: e.versionId,
          source: 'text_layer',
          pageCount: e.pageCount,
          pageNos: e.stored.filter((p) => p.hasText && created.has(p.pageNo)).map((p) => p.pageNo),
        },
      }),
    );
  }

  /** Where a page's text renditions are, or undefined when the page's text was never extracted. */
  async locate(
    trx: Tx,
    versionId: string,
    pageNo: number,
  ): Promise<{ text: StoredBlobRef; words: StoredBlobRef } | undefined> {
    const [text, words] = await Promise.all([
      this.content.findRendition(trx, versionId, 'ocr_text', pageNo, TEXT_LAYER_PARAMS_HASH),
      this.content.findRendition(trx, versionId, 'ocr_words', pageNo, TEXT_LAYER_PARAMS_HASH),
    ]);
    if (!text || !words) return undefined;
    return {
      text: await this.renditions.locate(trx, text.blobSha256),
      words: await this.renditions.locate(trx, words.blobSha256),
    };
  }

  /** Reads a located page text (outside any transaction). */
  async load(pageNo: number, at: { text: StoredBlobRef; words: StoredBlobRef }): Promise<PageText> {
    const [text, wordsRaw] = await Promise.all([this.read(at.text), this.read(at.words)]);
    const stored = JSON.parse(wordsRaw.toString('utf8')) as StoredWords;
    return {
      pageNo,
      text: text.toString('utf8'),
      words: stored.words,
      confidence: stored.confidence,
      source: stored.source,
      truncated: stored.truncated,
    };
  }

  /**
   * The text of one page, extracting it on first request when the version was processed before T3.21
   * (single-flight through `RenditionService.getOrCreate`; `document.text_extracted` is emitted for it).
   */
  async getOrCreatePage(
    tx: TxRunner,
    input: {
      tenantId: string;
      userId: string;
      documentId: string;
      versionId: string;
      originalSha256: string;
      mime: string;
      pageNo: number;
      pageCount: number;
    },
  ): Promise<{ text: StoredBlobRef; words: StoredBlobRef }> {
    const id: RenditionIdentity = {
      versionId: input.versionId,
      kind: 'ocr_words',
      pageNo: input.pageNo,
      paramsHash: TEXT_LAYER_PARAMS_HASH,
    };
    const find = (trx: Tx) => this.locate(trx, input.versionId, input.pageNo);
    return this.renditions.getOrCreate(tx, input.tenantId, id, find, async () => {
      const { source, derived } = await tx(async (trx) => ({
        source: await this.renditions.locate(trx, input.originalSha256),
        derived: await this.volumes.forRole(trx, 'derived'),
      }));
      const result = await this.extract(
        { bucket: source.bucket, key: source.key },
        input.mime === PDF ? 'pdf' : 'other',
        input.pageCount,
        { pages: [input.pageNo] },
      );
      const stored = await this.storeBlobs(derived, input.tenantId, result.pages);
      return tx(async (trx) => {
        const created = await this.record(
          trx,
          input.tenantId,
          derived,
          input.versionId,
          stored,
          result.engine,
        );
        await this.emitExtracted(trx, { ...input, created, stored });
        const at = await find(trx);
        if (!at) throw new AppError('INTERNAL', 'Page text was not recorded');
        return at;
      });
    });
  }

  private async read(ref: StoredBlobRef): Promise<Buffer> {
    const res = await this.store.get({ bucket: ref.bucket, key: ref.key as TenantKey });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(Buffer.from(c as Uint8Array));
    return Buffer.concat(chunks);
  }
}

/** The `ocr_words` blob: fixed key order, so the same extraction always gives the same bytes (and sha256). */
export function wordsJson(p: TextLayerPage): string {
  const stored: StoredWords = {
    v: TEXT_LAYER_FORMAT_VERSION,
    source: 'text_layer',
    confidence: null,
    truncated: p.truncated,
    words: p.words.map((w) => ({ t: w.t, x: w.x, y: w.y, w: w.w, h: w.h })),
  };
  return JSON.stringify(stored);
}

function blobRow(derived: VolumeInfo, b: { sha256: string; key: string; bytes: number }, mime: string) {
  return {
    sha256: b.sha256,
    volumeId: derived.id,
    storageKey: b.key,
    sizeBytes: b.bytes,
    mime,
    scanStatus: 'not_scanned' as const,
    scanEngineVersion: null,
  };
}

function renditionRow(
  versionId: string,
  pageNo: number,
  kind: 'ocr_text' | 'ocr_words',
  b: { sha256: string; bytes: number },
  contentType: string,
  engine: string,
) {
  return {
    versionId,
    pageNo,
    kind,
    blobSha256: b.sha256,
    paramsHash: TEXT_LAYER_PARAMS_HASH,
    producedBy: 'imaging/text-layer',
    producedByVersion: engine,
    contentType,
    sizeBytes: b.bytes,
  };
}
