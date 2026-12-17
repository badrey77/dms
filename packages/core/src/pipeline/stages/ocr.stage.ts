import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { OcrPage } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { IMAGING_PORT, ImagingError, type ImagingPort } from '../../content/imaging.client.js';
import { RenditionService } from '../../content/rendition.service.js';
import { TextLayerService } from '../../content/text-layer.service.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { ENV } from '../../platform/tokens.js';
import { StageError } from '../errors.js';
import { OCR_SETTINGS_PORT, resolveOcrLanguage, type OcrSettingsPort } from '../ocr-language.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

/** Pages per `/ocr` call (the sidecar takes at most 20 by default and works through them one by one). */
export const OCR_BATCH_PAGES = 10;

/**
 * `ocr` (T8.21, T8.24; D-04 stage 5): reads the pages that have no text (scans, image-only PDFs) with Tesseract
 * through the sidecar and stores, per page, an `ocr_text` and an `ocr_words` rendition (words in logical order
 * with confidence `c` and direction `d`) plus the page's text pointer, then emits `document.text_extracted` with
 * `source: 'ocr'` so the search projection reindexes. Pages that already have a text layer are never OCR'd; when
 * there is nothing to read the stage is `skipped`.
 *
 * Input: the cleaned PDF of the `cleanup` stage when there is one (found in the stage's last `done` run), else the
 * original (or the converted PDF). A retry from `ocr` therefore reuses `cleanup` and `normalize` outputs.
 * Language: see {@link resolveOcrLanguage}.
 */
@Injectable()
export class OcrStage implements StageHandler {
  readonly stage = 'ocr' as const;

  constructor(
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
    private readonly textLayer: TextLayerService,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
    @Inject(ENV) private readonly env: Pick<Env, 'OCR_DEFAULT_LANGUAGE' | 'OCR_FALLBACK_LANGUAGE'>,
    @Optional() @Inject(OCR_SETTINGS_PORT) private readonly settings?: OcrSettingsPort,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { tenantId, job } = ctx;
    const versionId = job.versionId;
    if (!versionId) throw new StageError('INTERNAL', 'ocr before register');
    const plan = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item?.sha256) throw new StageError('INTERNAL', 'ocr before scan');
      const pages = await this.content.pagesNeedingOcr(trx, versionId);
      if (pages.length === 0) return undefined;
      const cleaned = await this.cleanedPdf(trx, job.id);
      return {
        pages,
        pageCount: await this.content.pageCount(trx, versionId),
        source: cleaned
          ? await this.renditions.locate(trx, cleaned)
          : await this.renditions.locateRenderable(trx, versionId, item.sha256),
        usedCleaned: cleaned !== undefined,
        derived: await this.volumes.forRole(trx, 'derived'),
        lang: await resolveOcrLanguage(trx, job, this.settings, this.env.OCR_DEFAULT_LANGUAGE),
      };
    });
    if (!plan) return { skipped: true, output: { reason: 'every page has text' } };

    const opts = { ...(ctx.traceparent && { traceparent: ctx.traceparent }), signal: ctx.signal };
    const source = { bucket: plan.source.bucket, key: plan.source.key };
    const pages: OcrPage[] = [];
    let engine = 'none';
    for (let i = 0; i < plan.pages.length; i += OCR_BATCH_PAGES) {
      let res;
      try {
        res = await this.imaging.ocr(
          {
            source,
            pages: plan.pages.slice(i, i + OCR_BATCH_PAGES),
            languages: plan.lang.language,
            defaultLanguage: this.env.OCR_FALLBACK_LANGUAGE,
            autoRotate: true,
            searchablePdf: false,
          },
          opts,
        );
      } catch (e) {
        // A permanent refusal from the engine (unknown language, unreadable page) is an OCR failure, not a corrupt file.
        if (e instanceof ImagingError && !e.retryable && ['UNSUPPORTED_LANGUAGE', 'VALIDATION_FAILED'].includes(e.code))
          throw new StageError('OCR_FAILED', e.message, false, { cause: e });
        throw e;
      }
      pages.push(...res.pages);
      engine = res.engine.version;
    }
    const stored = await this.textLayer.storeOcrBlobs(plan.derived, tenantId, pages);
    const withText = pages.filter((p) => p.text.length > 0);
    const confidences = withText.map((p) => p.confidence).filter((c): c is number => c !== null);
    const mean = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : null;

    return {
      output: {
        pages: pages.length,
        pagesWithText: withText.length,
        confidence: mean === null ? null : Math.round(mean * 10000) / 10000,
        languages: [...new Set(pages.map((p) => p.language))],
        scripts: [...new Set(pages.flatMap((p) => (p.script ? [p.script] : [])))],
        language: plan.lang,
        usedCleaned: plan.usedCleaned,
        engine,
      },
      commit: async (trx) => {
        const created = await this.textLayer.record(trx, tenantId, plan.derived, versionId, stored, engine, 'ocr');
        await this.textLayer.emitExtracted(trx, {
          tenantId,
          userId: job.createdBy,
          documentId: job.documentId,
          versionId,
          pageCount: plan.pageCount,
          created,
          stored,
          source: 'ocr',
        });
        return { renditionsCreated: created.length * 2 };
      },
    };
  }

  /** sha256 of the cleaned PDF written by the last successful `cleanup` run of the job. */
  private async cleanedPdf(trx: Tx, jobId: string): Promise<string | undefined> {
    const row = await trx
      .selectFrom('ingest_stage_run')
      .select('output')
      .where('job_id', '=', jobId)
      .where('stage', '=', 'cleanup')
      .where('status', '=', 'done')
      .orderBy('attempt', 'desc')
      .executeTakeFirst();
    const out = row?.output as { cleanedPdf?: string } | null | undefined;
    return out?.cleanedPdf;
  }
}
