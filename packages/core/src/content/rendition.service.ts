import { Inject, Injectable } from '@nestjs/common';
import type { PagePreset, RenderedPage } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';
import { ContentService } from './content.service.js';
import { IMAGING_PORT, type ImagingPort } from './imaging.client.js';
import { WEBP, kindForPreset, pagePresetParamsHash } from './renditions.js';
import { VolumeRegistry, type VolumeInfo } from './volume-registry.js';

export type TxRunner = <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;

export interface StoredBlobRef {
  sha256: string;
  bucket: string;
  key: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * Page renditions (D-15): rendering through the sidecar, recording `file_blob` + `rendition` rows, and
 * `getOrCreate` for pages that were not rendered eagerly (single-flight per process).
 * Sidecar calls never run inside a DB transaction.
 */
@Injectable()
export class RenditionService {
  private readonly inflight = new Map<string, Promise<StoredBlobRef>>();

  constructor(
    private readonly content: ContentService,
    private readonly volumes: VolumeRegistry,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
  ) {}

  /** Calls the sidecar; outputs land content-addressed on the derived volume. */
  async render(
    source: { bucket: string; key: string },
    derived: VolumeInfo,
    tenantId: string,
    pages: number[],
    preset: PagePreset,
    opts: { traceparent?: string; signal?: AbortSignal } = {},
  ): Promise<{ pages: RenderedPage[]; engine: string }> {
    const keyPrefix = this.tenantRoot(derived, tenantId);
    const res = await this.imaging.render(
      { source, pages, preset, output: { bucket: derived.bucket, keyPrefix } },
      opts,
    );
    return { pages: res.pages, engine: res.engine.version };
  }

  /** Records rendered pages (idempotent). `view` renders also become the page's image pointer. */
  async record(
    trx: Tx,
    tenantId: string,
    derived: VolumeInfo,
    versionId: string,
    preset: PagePreset,
    rendered: RenderedPage[],
    engine: string,
  ): Promise<number[]> {
    const created: number[] = [];
    for (const p of rendered) {
      await this.content.registerBlob(trx, tenantId, {
        sha256: p.sha256,
        volumeId: derived.id,
        storageKey: p.key,
        sizeBytes: p.bytes,
        mime: WEBP,
        scanStatus: 'not_scanned',
        scanEngineVersion: null,
      });
      const isNew = await this.content.addRendition(trx, tenantId, {
        versionId,
        pageNo: p.pageNo,
        kind: kindForPreset(preset),
        blobSha256: p.sha256,
        paramsHash: pagePresetParamsHash(preset),
        producedBy: 'imaging/render',
        producedByVersion: engine,
        contentType: WEBP,
        sizeBytes: p.bytes,
        widthPx: p.widthPx,
        heightPx: p.heightPx,
      });
      if (preset === 'view') await this.content.setPageImage(trx, versionId, p.pageNo, p.sha256);
      if (isNew) created.push(p.pageNo);
    }
    return created;
  }

  /**
   * The page image of a version at a preset, rendering it on first request (MASTER_PLAN §3.5 presets; pages
   * past the eager window, and `zoom`). Concurrent requests for the same page share one sidecar call.
   */
  async getOrCreatePage(
    tx: TxRunner,
    tenantId: string,
    versionId: string,
    originalSha256: string,
    pageNo: number,
    preset: PagePreset,
  ): Promise<StoredBlobRef> {
    const existing = await tx((trx) => this.lookup(trx, versionId, pageNo, preset));
    if (existing) return existing;
    const flightKey = `${tenantId}:${versionId}:${pageNo}:${preset}`;
    let flight = this.inflight.get(flightKey);
    if (!flight) {
      flight = this.renderOne(tx, tenantId, versionId, originalSha256, pageNo, preset).finally(() =>
        this.inflight.delete(flightKey),
      );
      this.inflight.set(flightKey, flight);
    }
    return flight;
  }

  async lookup(
    trx: Tx,
    versionId: string,
    pageNo: number,
    preset: PagePreset,
  ): Promise<StoredBlobRef | undefined> {
    const r = await this.content.findRendition(
      trx,
      versionId,
      kindForPreset(preset),
      pageNo,
      pagePresetParamsHash(preset),
    );
    if (!r) return undefined;
    return this.locate(trx, r.blobSha256);
  }

  /** Bucket + key of a stored blob. */
  async locate(trx: Tx, sha256: string): Promise<StoredBlobRef> {
    const blob = await this.content.findBlob(trx, sha256);
    if (!blob) throw new AppError('NOT_FOUND', 'Content not found');
    const vol = await this.volumes.byId(trx, blob.volumeId);
    return {
      sha256,
      bucket: vol.bucket,
      key: blob.storageKey,
      contentType: blob.mime,
      sizeBytes: blob.sizeBytes,
    };
  }

  tenantRoot(volume: VolumeInfo, tenantId: string): string {
    return `${volume.prefix ? `${volume.prefix}/` : ''}tenants/${tenantId}`;
  }

  private async renderOne(
    tx: TxRunner,
    tenantId: string,
    versionId: string,
    originalSha256: string,
    pageNo: number,
    preset: PagePreset,
  ): Promise<StoredBlobRef> {
    const { source, derived } = await tx(async (trx) => ({
      source: await this.locate(trx, originalSha256),
      derived: await this.volumes.forRole(trx, 'derived'),
    }));
    const { pages, engine } = await this.render(
      { bucket: source.bucket, key: source.key },
      derived,
      tenantId,
      [pageNo],
      preset,
    );
    return tx(async (trx) => {
      await this.record(trx, tenantId, derived, versionId, preset, pages, engine);
      const stored = await this.lookup(trx, versionId, pageNo, preset);
      if (!stored) throw new AppError('INTERNAL', 'Rendition was not recorded');
      return stored;
    });
  }
}
