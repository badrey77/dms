import { Inject, Injectable } from '@nestjs/common';
import { RenditionCreated, createEvent } from '@dms/contracts/events';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { IMAGING_PORT, type ImagingPort } from '../../content/imaging.client.js';
import { PIPE_EVENTS_PORT, type PipeEventsPort } from '../../content/ports.js';
import { RenditionService } from '../../content/rendition.service.js';
import { NORMALIZED_PDF_PARAMS_HASH, PDF } from '../../content/renditions.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { StageError } from '../errors.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

/** Pages rendered eagerly (`view` + `thumb`); later pages are rendered on first request (T1.26). */
export const EAGER_PAGES = 50;

/**
 * `normalize` v1 (T1.26, D-04 stage 3) for PDF, TIFF, JPEG, PNG: page count and sizes (`page` rows), `view`
 * page images and thumbnails for the first {@link EAGER_PAGES} pages, and a `normalized_pdf` for images.
 * The orchestrator moves the document `captured → processing` when this stage starts.
 *
 * Deterministic re-runs: sidecar outputs are content-addressed and every row is insert-if-absent, so a replay
 * writes nothing new.
 */
@Injectable()
export class NormalizeStage implements StageHandler {
  readonly stage = 'normalize' as const;

  constructor(
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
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

    return {
      output: {
        pageCount: info.pageCount,
        format: info.format,
        eagerPages: eager.length,
        normalizedPdf: pdf?.sha256 ?? null,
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
        return { renditionsCreated: createdView.length + createdThumb.length + (pdf ? 1 : 0) };
      },
    };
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
