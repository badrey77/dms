import { Inject, Injectable } from '@nestjs/common';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { IMAGING_PORT, type ImagingPort } from '../../content/imaging.client.js';
import { RenditionService } from '../../content/rendition.service.js';
import { PDF } from '../../content/renditions.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { StageError } from '../errors.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

/** Documents above this many pages skip cleanup (one cleaned PDF per call; OCR page fan-out is Phase 10). */
export const CLEANUP_MAX_PAGES = 100;

/**
 * `cleanup` (T8.21, D-04 stage 4): deskew and despeckle a scan before OCR. It only runs for documents whose pages
 * ALL need OCR (raster images, image-only PDFs); a PDF with a text layer, or a mix of text and image pages, is
 * skipped and OCR reads the original. The cleaned PDF keeps the page sizes of the source (so word boxes line up
 * with the page images) and is recorded as a blob; its hash is the stage output (`cleanedPdf`) that `ocr` reads,
 * which is also what makes "retry from ocr" reuse it. The original is never modified.
 */
@Injectable()
export class CleanupStage implements StageHandler {
  readonly stage = 'cleanup' as const;

  constructor(
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { tenantId, job } = ctx;
    const versionId = job.versionId;
    if (!versionId) throw new StageError('INTERNAL', 'cleanup before register');
    const plan = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item?.sha256) throw new StageError('INTERNAL', 'cleanup before scan');
      const [pages, needing] = await Promise.all([
        this.content.pageCount(trx, versionId),
        this.content.pagesNeedingOcr(trx, versionId),
      ]);
      if (needing.length === 0) return { skip: 'the document has a text layer' };
      if (needing.length !== pages) return { skip: 'only some pages need OCR; they are read from the original' };
      if (pages > CLEANUP_MAX_PAGES) return { skip: `more than ${CLEANUP_MAX_PAGES} pages` };
      return {
        pages,
        source: await this.renditions.locateRenderable(trx, versionId, item.sha256),
        derived: await this.volumes.forRole(trx, 'derived'),
      };
    });
    if ('skip' in plan) return { skipped: true, output: { reason: plan.skip } };

    const res = await this.imaging.cleanup(
      {
        source: { bucket: plan.source.bucket, key: plan.source.key },
        deskew: true,
        despeckle: true,
        rotate: false,
        output: { bucket: plan.derived.bucket, keyPrefix: this.renditions.tenantRoot(plan.derived, tenantId) },
      },
      { ...(ctx.traceparent && { traceparent: ctx.traceparent }), signal: ctx.signal },
    );
    return {
      output: {
        cleanedPdf: res.sha256,
        pages: res.pages.map((p) => ({ pageNo: p.pageNo, deskewDeg: p.deskewDeg })),
        engine: res.engine.version,
      },
      commit: async (trx) => {
        await this.content.registerBlob(trx, tenantId, {
          sha256: res.sha256,
          volumeId: plan.derived.id,
          storageKey: res.key,
          sizeBytes: res.bytes,
          mime: PDF,
          scanStatus: 'not_scanned',
          scanEngineVersion: null,
        });
      },
    };
  }
}
