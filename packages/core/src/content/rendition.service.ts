import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { PagePreset, RenderedPage } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { ContentService, type RenditionIdentity } from './content.service.js';
import { IMAGING_PORT, type ImagingPort } from './imaging.client.js';
import { NATIVE_MIMES, NORMALIZED_PDF_PARAMS_HASH, WEBP, kindForPreset, pagePresetParamsHash } from './renditions.js';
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
  private readonly inflight = new Map<string, Promise<unknown>>();
  /** Claim lease: a sidecar call is bounded by IMAGING_TIMEOUT_MS; a little slack for recording. */
  private readonly leaseMs: number;
  private readonly holderPrefix = `${hostname()}:${process.pid}`;

  constructor(
    private readonly content: ContentService,
    private readonly volumes: VolumeRegistry,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
    @Inject(ENV) env: Pick<Env, 'IMAGING_TIMEOUT_MS'>,
  ) {
    this.leaseMs = env.IMAGING_TIMEOUT_MS + 5_000;
  }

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
   * Lazy, single-flight production of a rendition (T3.22, D-15). Returns `find()` when the rendition exists;
   * otherwise exactly one caller across every process runs `produce()` (which calls the sidecar outside any
   * transaction and records the rendition rows) and the others wait for its result:
   * - in one process, concurrent callers share one promise;
   * - across processes, the first caller inserts a `rendition_claim` row (committed before producing); the
   *   others poll `find()` until the rendition appears, take the claim over when its lease expired (the holder
   *   crashed), or claim it themselves when the holder gave up (released without a result).
   * Gives up with 503 `SERVICE_UNAVAILABLE` (retryable) after `waitMs`.
   */
  async getOrCreate<T>(
    tx: TxRunner,
    tenantId: string,
    id: RenditionIdentity,
    find: (trx: Tx) => Promise<T | undefined>,
    produce: () => Promise<T>,
    opts: { leaseMs?: number; waitMs?: number } = {},
  ): Promise<T> {
    const existing = await tx(find);
    if (existing !== undefined) return existing;
    const flightKey = `${tenantId}:${id.versionId}:${id.kind}:${id.pageNo ?? 0}:${id.paramsHash}`;
    const shared = this.inflight.get(flightKey) as Promise<T> | undefined;
    if (shared) return shared;
    const flight = this.claimAndProduce(tx, tenantId, id, find, produce, opts).finally(() =>
      this.inflight.delete(flightKey),
    );
    this.inflight.set(flightKey, flight);
    return flight;
  }

  private async claimAndProduce<T>(
    tx: TxRunner,
    tenantId: string,
    id: RenditionIdentity,
    find: (trx: Tx) => Promise<T | undefined>,
    produce: () => Promise<T>,
    opts: { leaseMs?: number; waitMs?: number },
  ): Promise<T> {
    const leaseMs = opts.leaseMs ?? this.leaseMs;
    const deadline = Date.now() + (opts.waitMs ?? leaseMs + 5_000);
    const holder = `${this.holderPrefix}:${randomUUID()}`;
    let pause = 25;
    for (;;) {
      const claimed = await tx(async (trx) => {
        const found = await find(trx);
        if (found !== undefined) return { found };
        return { claimed: await this.content.claimRendition(trx, tenantId, id, leaseMs, holder) };
      });
      if ('found' in claimed) return claimed.found as T;
      if (claimed.claimed) {
        try {
          return await produce();
        } finally {
          await tx((trx) => this.content.releaseRenditionClaim(trx, id, holder)).catch(() => undefined);
        }
      }
      if (Date.now() + pause > deadline)
        throw new AppError('SERVICE_UNAVAILABLE', 'The rendition is still being produced; retry shortly');
      await sleep(pause);
      pause = Math.min(pause * 2, 250);
    }
  }

  /**
   * The page image of a version at a preset, rendering it on first request (MASTER_PLAN §3.5 presets; pages
   * past the eager window, and `zoom`). Concurrent requests for the same page, in any process, render it once.
   */
  async getOrCreatePage(
    tx: TxRunner,
    tenantId: string,
    versionId: string,
    originalSha256: string,
    pageNo: number,
    preset: PagePreset,
  ): Promise<StoredBlobRef> {
    return this.getOrCreate(
      tx,
      tenantId,
      { versionId, kind: kindForPreset(preset), pageNo, paramsHash: pagePresetParamsHash(preset) },
      (trx) => this.lookup(trx, versionId, pageNo, preset),
      () => this.renderOne(tx, tenantId, versionId, originalSha256, pageNo, preset),
    );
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

  /**
   * The object the sidecar can read pages from: the original when it is a PDF or raster image, the converted
   * `normalized_pdf` for Office, HTML and e-mail originals (T8.22).
   */
  async locateRenderable(trx: Tx, versionId: string, originalSha256: string): Promise<StoredBlobRef> {
    const original = await this.locate(trx, originalSha256);
    if (NATIVE_MIMES.has(original.contentType)) return original;
    const r = await this.content.findRendition(trx, versionId, 'normalized_pdf', null, NORMALIZED_PDF_PARAMS_HASH);
    if (!r) throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being converted');
    return this.locate(trx, r.blobSha256);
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
      source: await this.locateRenderable(trx, versionId, originalSha256),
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
