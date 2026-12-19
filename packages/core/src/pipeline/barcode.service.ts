import { Inject, Injectable } from '@nestjs/common';
import { loadItems } from '../capture/ingest-jobs.js';
import { IMAGING_PORT, ImagingError, type ImagingPort } from '../content/imaging.client.js';
import { RenditionService } from '../content/rendition.service.js';
import { StageError } from './errors.js';
import type { StageContext } from './stage.js';

/**
 * Barcodes of a job's document (T10.21, closes the Phase 9 gap): decoded by the sidecar from the document's renderable file
 * (the original PDF or image, or the converted PDF). They feed the classification rules (`barcodes`) and the extraction hints
 * (`barcode`). A sidecar that does not know `/barcodes` (older image) yields no barcodes, anything else retries.
 */
@Injectable()
export class BarcodeService {
  constructor(
    private readonly renditions: RenditionService,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
  ) {}

  async decode(ctx: StageContext): Promise<string[]> {
    const { job } = ctx;
    if (!job.versionId) throw new StageError('INTERNAL', 'barcodes before register');
    const source = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item?.sha256) throw new StageError('INTERNAL', 'barcodes before scan');
      return this.renditions.locateRenderable(trx, job.versionId!, item.sha256);
    });
    try {
      const res = await this.imaging.barcodes({ source: { bucket: source.bucket, key: source.key } }, { ...(ctx.traceparent && { traceparent: ctx.traceparent }), signal: ctx.signal });
      return [...new Set(res.pages.flatMap((p) => p.barcodes.map((b) => b.text)))];
    } catch (e) {
      if (e instanceof ImagingError && [404, 405, 501].includes(e.status)) return [];
      throw e;
    }
  }
}
