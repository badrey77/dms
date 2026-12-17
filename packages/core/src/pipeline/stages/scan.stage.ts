import type { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { BlobNotFoundError, type BlobStore, type BlobLocation, type TenantKey } from '@dms/storage';
import { assertStorageQuota } from '../../tenancy/quota-check.js';
import { loadItems } from '../../capture/ingest-jobs.js';
import { ContentService } from '../../content/content.service.js';
import { PIPE_AUDIT_PORT, type PipeAuditPort } from '../../content/ports.js';
import { BLOB_STORE, MALWARE_SCANNER } from '../../content/tokens.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { ScanLimitError, ScannerUnavailableError, type MalwareScanner } from '../clamav.js';
import { AppError } from '../../platform/errors.js';
import { StageError } from '../errors.js';
import { MAX_IMAGE_PIXELS, sniff } from '../sniff.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

const SNIFF_BYTES = 64 * 1024;

/**
 * `scan` (T1.24, D-04 stage 1): one streaming pass over the staging object computes sha256 and size, keeps the
 * head for magic-byte sniffing and feeds ClamAV INSTREAM. Then:
 * - infected → copy to the quarantine volume, drop staging, upload `consumed`, audit, job `failed/MALWARE`;
 * - not on the allowlist / limits → job fails (`UNSUPPORTED_TYPE`, `SIZE_MISMATCH`, `FILE_TOO_LARGE`);
 * - clean → server-side copy into the primary CAS key, `file_blob` (on conflict do nothing), item hash/type,
 *   upload `consumed`; the staging object is deleted after commit. Duplicate policy `allow` (B1).
 * Skipped when the item's blob is already `clean` under the same signature DB version (replays, retries).
 */
@Injectable()
export class ScanStage implements StageHandler {
  readonly stage = 'scan' as const;

  constructor(
    private readonly content: ContentService,
    private readonly volumes: VolumeRegistry,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(MALWARE_SCANNER) private readonly scanner: MalwareScanner,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { tenantId, job } = ctx;
    const setup = await ctx.tx(async (trx) => {
      const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
      if (!item) throw new StageError('UPLOAD_NOT_FOUND', 'job has no primary item');
      const upload = await trx
        .selectFrom('upload')
        .select(['id', 'size_bytes', 'staging_volume_id', 'staging_key', 'status'])
        .where('id', '=', item.uploadId)
        .executeTakeFirst();
      if (!upload) throw new StageError('UPLOAD_NOT_FOUND', `upload ${item.uploadId} not found`);
      const limits = await trx
        .selectFrom('tenant_upload_limits')
        .select('max_file_bytes')
        .executeTakeFirst();
      const existing = item.sha256 ? await this.content.findBlob(trx, item.sha256) : undefined;
      // D-38 / T7.21: a batch that slipped past the API check fails here, for good (no retry). Deduplicated bytes are free.
      let quota: AppError | undefined;
      if (!existing) {
        try {
          await assertStorageQuota(trx, Number(upload.size_bytes));
        } catch (e) {
          if (e instanceof AppError && e.code === 'QUOTA_EXCEEDED') quota = e;
          else throw e;
        }
      }
      return {
        quota,
        item,
        upload,
        staging: await this.volumes.byId(trx, upload.staging_volume_id),
        primary: await this.volumes.forRole(trx, 'primary'),
        quarantine: await this.volumes.forRole(trx, 'quarantine'),
        existing,
        maxBytes: limits?.max_file_bytes == null ? undefined : Number(limits.max_file_bytes),
      };
    });
    if (setup.quota)
      return this.reject(
        ctx,
        setup.upload.id,
        new StageError('QUOTA_EXCEEDED', setup.quota.message, false, { cause: setup.quota }),
      );
    const engine = await this.scannerVersion();
    const { item, upload, staging, primary, quarantine, existing } = setup;

    if (existing?.scanStatus === 'clean' && existing.scanEngineVersion === engine) {
      return {
        skipped: true,
        output: { sha256: existing.sha256, reason: 'already scanned with this signature DB' },
      };
    }

    const stagingLoc: BlobLocation = {
      bucket: staging.bucket,
      key: upload.staging_key as TenantKey,
    };
    let source: Readable;
    try {
      source = (await this.store.get(stagingLoc)).body;
    } catch (e) {
      if (e instanceof BlobNotFoundError && existing) {
        // Promoted by an earlier attempt whose verdict predates this signature DB: nothing left to rescan.
        return { output: { sha256: existing.sha256, reason: 'staging already promoted' } };
      }
      throw e;
    }

    const hash = createHash('sha256');
    let size = 0;
    const headChunks: Buffer[] = [];
    let headLen = 0;
    const declared = Number(upload.size_bytes);
    const limit = Math.min(declared, setup.maxBytes ?? Number.MAX_SAFE_INTEGER);
    let overLimit = false;
    async function* tee(): AsyncIterable<Uint8Array> {
      for await (const raw of source) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
        size += chunk.length;
        if (size > limit) {
          // Bigger than declared or than the tenant limit: stop reading, the size check below fails the job.
          overLimit = true;
          source.destroy();
          return;
        }
        hash.update(chunk);
        if (headLen < SNIFF_BYTES) {
          headChunks.push(chunk.subarray(0, SNIFF_BYTES - headLen));
          headLen += Math.min(chunk.length, SNIFF_BYTES - headLen);
        }
        yield chunk;
      }
    }

    let verdict;
    try {
      verdict = await this.scanner.scan(tee());
    } catch (e) {
      if (overLimit) verdict = { infected: false };
      else if (e instanceof ScanLimitError)
        throw new StageError('FILE_TOO_LARGE', `too large for the malware scanner: ${e.message}`);
      else if (e instanceof ScannerUnavailableError)
        throw new StageError('INTERNAL', e.message, true, { cause: e });
      else throw e;
    }
    if (verdict.infected) {
      const qKey = this.volumes.keys(quarantine, tenantId).quarantine(item.uploadId);
      await this.store.copy(stagingLoc, { bucket: quarantine.bucket, key: qKey });
      await this.store.delete(stagingLoc);
      const signature = verdict.signature ?? 'unknown';
      return {
        output: { signature, engine },
        commit: async (trx) => {
          await this.consume(trx, item.uploadId);
          await this.audit.record(trx, {
            action: 'ingest.malware_detected',
            actorId: null,
            resourceType: 'ingest_job',
            resourceId: job.id,
            details: {
              uploadId: item.uploadId,
              filename: item.filename,
              signature,
              engine,
              quarantineKey: qKey,
              submittedBy: job.createdBy,
            },
          });
        },
        fail: new StageError('MALWARE', `malware detected: ${signature}`),
      };
    }

    if (overLimit) {
      if (setup.maxBytes !== undefined && size > setup.maxBytes) {
        return this.reject(
          ctx,
          item.uploadId,
          new StageError(
            'FILE_TOO_LARGE',
            `larger than the workspace limit of ${setup.maxBytes} bytes`,
          ),
        );
      }
      return this.reject(
        ctx,
        item.uploadId,
        new StageError('SIZE_MISMATCH', `more bytes than the declared ${declared}`),
      );
    }

    if (size !== declared)
      return this.reject(
        ctx,
        item.uploadId,
        new StageError('SIZE_MISMATCH', `declared ${declared} bytes, got ${size}`),
      );

    const head = Buffer.concat(headChunks);
    const sniffed = sniff(head, MAX_IMAGE_PIXELS, { filename: item.filename });
    if (!sniffed.ok) {
      const err =
        sniffed.reason === 'unsupported'
          ? new StageError(
              'UNSUPPORTED_TYPE',
              `${sniffed.detected} is not accepted (PDF, TIFF, JPEG, PNG, Office, HTML or e-mail)`,
            )
          : new StageError(
              'FILE_TOO_LARGE',
              `${sniffed.width}x${sniffed.height} px image exceeds the pixel limit`,
            );
      return this.reject(ctx, item.uploadId, err);
    }

    const sha256 = hash.digest('hex');
    const target: BlobLocation = this.volumes.blobLocation(primary, tenantId, sha256);
    if (!(await this.store.head(target)))
      await this.store.copy(stagingLoc, target, { contentType: sniffed.mime });

    return {
      output: { sha256, size, mime: sniffed.mime, engine },
      commit: async (trx) => {
        const stored = await this.content.registerBlob(trx, tenantId, {
          sha256,
          volumeId: primary.id,
          storageKey: target.key,
          sizeBytes: size,
          mime: sniffed.mime,
          scanStatus: 'clean',
          scanEngineVersion: engine,
        });
        if (stored.scanEngineVersion !== engine)
          await this.content.markScanned(trx, sha256, engine);
        await trx
          .updateTable('ingest_item')
          .set({ sha256, mime: sniffed.mime, size_bytes: size })
          .where('id', '=', item.id)
          .execute();
        await this.consume(trx, item.uploadId);
        return { deduplicated: stored.volumeId !== primary.id || stored.storageKey !== target.key };
      },
      afterCommit: () => this.store.delete(stagingLoc),
    };
  }

  private async scannerVersion(): Promise<string> {
    try {
      return await this.scanner.version();
    } catch (e) {
      throw new StageError(
        'INTERNAL',
        `malware scanner unavailable: ${(e as Error).message}`,
        true,
        { cause: e },
      );
    }
  }

  /** Permanent rejection: the upload is used up (it cannot feed another job); staging expires on its own. */
  private reject(_ctx: StageContext, uploadId: string, err: StageError): StageOutcome {
    return { commit: (trx) => this.consume(trx, uploadId), fail: err };
  }

  private async consume(
    trx: Parameters<NonNullable<StageOutcome['commit']>>[0],
    uploadId: string,
  ): Promise<void> {
    await trx
      .updateTable('upload')
      .set({ status: 'consumed', consumed_at: new Date() })
      .where('id', '=', uploadId)
      .where('status', '<>', 'consumed')
      .execute();
  }
}
