import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { TenantKeys, type BlobStore } from '@dms/storage';
import { RenditionCreated, createEvent } from '@dms/contracts/events';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { CONVERTER_PORT, ConversionError, type ConverterPort } from '../../content/converter.js';
import { IMAGING_PORT, ImagingError, type ImagingPort } from '../../content/imaging.client.js';
import { PIPE_EVENTS_PORT, type PipeEventsPort } from '../../content/ports.js';
import { RenditionService } from '../../content/rendition.service.js';
import { NORMALIZED_PDF_PARAMS_HASH, PDF } from '../../content/renditions.js';
import { TextLayerService, type TextLayerResult } from '../../content/text-layer.service.js';
import { BLOB_STORE } from '../../content/tokens.js';
import { VolumeRegistry, type VolumeInfo } from '../../content/volume-registry.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { StageError } from '../errors.js';
import { isConvertible, type ConvertibleMime } from '../sniff.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

/** The PDF rendition of a version: made by the sidecar (`images`) or Gotenberg (`Office`, HTML, e-mail). */
interface NormalizedPdf {
  sha256: string;
  key: string;
  bytes: number;
  engine: { version: string };
  producedBy: string;
}

/** Originals above this are not sent to Gotenberg (memory: the bytes are held while converting). */
export const MAX_CONVERT_BYTES = 100 * 1024 * 1024;

/**
 * Pages rendered eagerly (`view` + `thumb`); the others are rendered on first request, single-flight
 * (`RenditionService.getOrCreate`, T3.22). The viewer draws PDFs with pdf.js from the original (T3.23), so
 * page images past the first screen are rarely needed.
 */
export const EAGER_PAGES = 3;

/**
 * `normalize` (T1.26, T3.21; D-04 stage 3) for PDF, TIFF, JPEG, PNG:
 * - page count and sizes (`page` rows);
 * - `view` page images and thumbnails for the first {@link EAGER_PAGES} pages;
 * - a `normalized_pdf` for images;
 * - the text layer of every page (`ocr_text` + `ocr_words`, `page.text_blob_sha256`), then
 *   `document.text_extracted`. A text layer pdfium cannot read does not fail the document (it is logged in the
 *   stage output); a retryable sidecar error retries the stage.
 * The orchestrator moves the document `captured → processing` when this stage starts.
 *
 * Deterministic re-runs: sidecar outputs are content-addressed and every row is insert-if-absent, so a replay
 * writes nothing new and emits no event.
 */
@Injectable()
export class NormalizeStage implements StageHandler {
  readonly stage = 'normalize' as const;

  constructor(
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
    private readonly textLayer: TextLayerService,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
    @Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort,
    @Inject(CONVERTER_PORT) private readonly converter: ConverterPort,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { tenantId, job } = ctx;
    const versionId = job.versionId;
    if (!versionId) throw new StageError('INTERNAL', 'normalize before register');
    const { original, derived, mime, filename, converted } = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item?.sha256 || !item.mime) throw new StageError('INTERNAL', 'normalize before scan');
      // A retry from `normalize` reuses the PDF an earlier attempt converted (Gotenberg output is not byte-stable).
      const done = isConvertible(item.mime)
        ? await this.content.findRendition(trx, versionId, 'normalized_pdf', null, NORMALIZED_PDF_PARAMS_HASH)
        : undefined;
      return {
        original: await this.renditions.locate(trx, item.sha256),
        derived: await this.volumes.forRole(trx, 'derived'),
        mime: item.mime,
        filename: item.filename,
        converted: done ? await this.renditions.locate(trx, done.blobSha256) : undefined,
      };
    });
    const opts = { ...(ctx.traceparent && { traceparent: ctx.traceparent }), signal: ctx.signal };
    let source = { bucket: original.bucket, key: original.key };
    const keyPrefix = this.renditions.tenantRoot(derived, tenantId);

    // Office, HTML and e-mail originals: the PDF rendition (T8.22) is what the sidecar inspects, renders and reads text from.
    let pdf: NormalizedPdf | undefined;
    if (isConvertible(mime)) {
      pdf = converted
        ? { sha256: converted.sha256, key: converted.key, bytes: converted.sizeBytes, engine: { version: 'gotenberg' }, producedBy: 'gotenberg/convert' }
        : await this.convert(original, mime, filename, derived, tenantId, opts);
      source = { bucket: derived.bucket, key: pdf.key };
    }

    const info = await this.imaging.inspect({ source }, opts);
    if (info.pageCount < 1) throw new StageError('CORRUPT_FILE', 'the document has no pages');

    if (!pdf && mime !== PDF) {
      const made = await this.imaging.toPdf({ source, output: { bucket: derived.bucket, keyPrefix } }, opts);
      pdf = { ...made, producedBy: 'imaging/to-pdf' };
    }
    const eager = Array.from({ length: Math.min(EAGER_PAGES, info.pageCount) }, (_, i) => i + 1);
    const view = await this.renditions.render(source, derived, tenantId, eager, 'view', opts);
    const thumb = await this.renditions.render(source, derived, tenantId, eager, 'thumb', opts);
    const { text, textError } = await this.extractText(source, info, opts);
    const storedText = text ? await this.textLayer.storeBlobs(derived, tenantId, text.pages) : [];

    return {
      output: {
        pageCount: info.pageCount,
        format: info.format,
        eagerPages: eager.length,
        normalizedPdf: pdf?.sha256 ?? null,
        textPages: storedText.filter((p) => p.hasText).length,
        ...(textError && { textLayerError: textError }),
      },
      commit: async (trx) => {
        await this.content.upsertPages(
          trx,
          tenantId,
          versionId,
          info.pages.map((p) => ({ pageNo: p.pageNo, widthPt: p.widthPt, heightPt: p.heightPt })),
        );
        // One-time fill of document_version.page_count (CORE: the only UPDATE its version guard allows).
        if (job.documentId && this.core.recordPageCount) {
          await this.core.recordPageCount(trx, {
            documentId: job.documentId,
            versionId,
            pageCount: info.pageCount,
          });
        }
        const createdView = await this.renditions.record(
          trx,
          tenantId,
          derived,
          versionId,
          'view',
          view.pages,
          view.engine,
        );
        const createdThumb = await this.renditions.record(
          trx,
          tenantId,
          derived,
          versionId,
          'thumb',
          thumb.pages,
          thumb.engine,
        );
        await this.emit(
          trx,
          tenantId,
          job.createdBy,
          job.documentId,
          versionId,
          'page_image',
          createdView,
        );
        await this.emit(
          trx,
          tenantId,
          job.createdBy,
          job.documentId,
          versionId,
          'thumbnail',
          createdThumb,
        );
        if (pdf) {
          await this.content.registerBlob(trx, tenantId, {
            sha256: pdf.sha256,
            volumeId: derived.id,
            storageKey: pdf.key,
            sizeBytes: pdf.bytes,
            mime: PDF,
            scanStatus: 'not_scanned',
            scanEngineVersion: null,
          });
          const created = await this.content.addRendition(trx, tenantId, {
            versionId,
            pageNo: null,
            kind: 'normalized_pdf',
            blobSha256: pdf.sha256,
            paramsHash: NORMALIZED_PDF_PARAMS_HASH,
            producedBy: pdf.producedBy,
            producedByVersion: pdf.engine.version,
            contentType: PDF,
            sizeBytes: pdf.bytes,
          });
          if (created)
            await this.emit(
              trx,
              tenantId,
              job.createdBy,
              job.documentId,
              versionId,
              'normalized_pdf',
              [],
            );
        }
        const createdText = text
          ? await this.textLayer.record(trx, tenantId, derived, versionId, storedText, text.engine)
          : [];
        await this.textLayer.emitExtracted(trx, {
          tenantId,
          userId: job.createdBy,
          documentId: job.documentId,
          versionId,
          pageCount: info.pageCount,
          created: createdText,
          stored: storedText,
        });
        return {
          renditionsCreated:
            createdView.length + createdThumb.length + (pdf ? 1 : 0) + createdText.length * 2,
        };
      },
    };
  }

  /** Gotenberg: the original's bytes in, a PDF out, stored content-addressed on the derived volume. */
  private async convert(
    original: { bucket: string; key: string; sizeBytes: number },
    mime: ConvertibleMime,
    filename: string,
    derived: VolumeInfo,
    tenantId: string,
    opts: { traceparent?: string; signal: AbortSignal },
  ): Promise<NormalizedPdf> {
    if (original.sizeBytes > MAX_CONVERT_BYTES)
      throw new StageError('FILE_TOO_LARGE', `${original.sizeBytes} bytes exceeds the conversion limit of ${MAX_CONVERT_BYTES}`);
    const res = await this.store.get({ bucket: original.bucket, key: original.key as never });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(Buffer.from(c as Uint8Array));
    let data: Uint8Array;
    try {
      data = await this.converter.toPdf({ mime, filename, data: Buffer.concat(chunks) }, opts);
    } catch (e) {
      if (e instanceof ConversionError && !e.retryable)
        throw new StageError('CONVERSION_FAILED', e.message, false, { cause: e });
      throw e;
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const key = new TenantKeys(tenantId, derived.prefix ? { volumePrefix: derived.prefix } : {}).blob(sha256);
    if (!(await this.store.head({ bucket: derived.bucket, key })))
      await this.store.put({ bucket: derived.bucket, key }, Buffer.from(data), { contentType: PDF, contentLength: data.length });
    return { sha256, key: key as string, bytes: data.length, engine: { version: 'gotenberg' }, producedBy: 'gotenberg/convert' };
  }

  /** The text layer; a permanent sidecar refusal (unreadable text, caps) leaves the document without text. */
  private async extractText(
    source: { bucket: string; key: string },
    info: { format: 'pdf' | 'tiff' | 'jpeg' | 'png'; pageCount: number; engine: { version: string } },
    opts: { traceparent?: string; signal?: AbortSignal },
  ): Promise<{ text?: TextLayerResult; textError?: string }> {
    try {
      return {
        text: await this.textLayer.extract(source, info.format, info.pageCount, {
          ...opts,
          engine: info.engine.version,
        }),
      };
    } catch (e) {
      if (e instanceof ImagingError && !e.retryable) return { textError: `${e.code}: ${e.message}` };
      throw e;
    }
  }

  private async emit(
    trx: Parameters<NonNullable<StageOutcome['commit']>>[0],
    tenantId: string,
    userId: string,
    documentId: string | null,
    versionId: string,
    kind: 'page_image' | 'thumbnail' | 'normalized_pdf',
    pageNos: number[],
  ): Promise<void> {
    if (kind !== 'normalized_pdf' && pageNos.length === 0) return;
    await this.events.emit(
      trx,
      createEvent(RenditionCreated, {
        tenantId,
        actor: { type: 'system', id: null, onBehalfOf: userId },
        aggregateId: versionId,
        ...(documentId && { documentId }),
        payload: { versionId, kind, pageNos },
      }),
    );
  }
}
