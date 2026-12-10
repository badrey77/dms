import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Tx } from '@dms/db';
import type { BlobStore, TenantKey } from '@dms/storage';
import { BLOB_STORE } from './tokens.js';
import { VolumeRegistry } from './volume-registry.js';

/**
 * `upload.expire` (T1.21): per tenant, uploads still `pending`/`uploaded` after `expires_at` become `expired`;
 * their staging objects are deleted and open multipart uploads aborted. The staging bucket's lifecycle rule is
 * the backstop. Runs inside the job's tenant transaction.
 */
@Injectable()
export class UploadExpiry {
  private readonly logger = new Logger(UploadExpiry.name);

  constructor(
    private readonly volumes: VolumeRegistry,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
  ) {}

  async expire(trx: Tx, batch = 200, now = new Date()): Promise<number> {
    const rows = await trx
      .selectFrom('upload')
      .select(['id', 'kind', 'multipart_upload_id', 'staging_volume_id', 'staging_key'])
      .where('status', 'in', ['pending', 'uploaded'])
      .where('expires_at', '<', now)
      .orderBy('expires_at')
      .limit(batch)
      .forUpdate()
      .skipLocked()
      .execute();
    for (const r of rows) {
      const vol = await this.volumes.byId(trx, r.staging_volume_id);
      const loc = { bucket: vol.bucket, key: r.staging_key as TenantKey };
      try {
        if (r.multipart_upload_id)
          await this.store.abortMultipart(loc, r.multipart_upload_id).catch(() => undefined);
        await this.store.delete(loc);
      } catch (e) {
        this.logger.warn(
          `upload ${r.id}: staging cleanup failed (${(e as Error).message}); lifecycle rule will remove it`,
        );
      }
      await trx.updateTable('upload').set({ status: 'expired' }).where('id', '=', r.id).execute();
    }
    return rows.length;
  }
}
