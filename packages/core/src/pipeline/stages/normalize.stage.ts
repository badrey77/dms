import { Inject, Injectable } from '@nestjs/common';
import { RenditionCreated, createEvent } from '@dms/contracts/events';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { IMAGING_PORT, ImagingError, type ImagingPort } from '../../content/imaging.client.js';
import { PIPE_EVENTS_PORT, type PipeEventsPort } from '../../content/ports.js';
import { RenditionService } from '../../content/rendition.service.js';
import { NORMALIZED_PDF_PARAMS_HASH, PDF } from '../../content/renditions.js';
import { TextLayerService, type TextLayerResult } from '../../content/text-layer.service.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { StageError } from '../errors.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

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
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { tenantId, job } = ctx;
    const versionId = job.versionId;
    if (!versionId) throw new StageError('INTERNAL', 'normalize before register');
    const { original, derived, mime } = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item?.sha256 || !item.mime) throw new StageError('INTERNAL', 'normalize before scan');
      return {
        original: await this.renditions.locate(trx, item.sha256),
        derived: await this.volumes.forRole(trx, 'derived'),
        mime: item.mime,
      };
    });
    const opts = { ...(ctx.traceparent && { traceparent: ctx.traceparent }), signal: ctx.signal };
    const source = { bucket: original.bucket, key: original.key };

    const info = await this.imaging.inspect({ source }, opts);
    if (info.pageCount < 1) throw new StageError('CORRUPT_FILE', 'the document has no pages');
    const keyPrefix = this.renditions.tenantRoot(derived, tenantId);

    const pdf =
      mime === PDF
        ? undefined
        : await this.imaging.toPdf({ source, output: { bucket: derived.bucket, keyPrefix } }, opts);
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
            producedBy: 'imaging/to-pdf',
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
