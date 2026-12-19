import { Inject, Injectable } from '@nestjs/common';
import { readAll, tenantKeys, type BlobStore } from '@dms/storage';
import { BLOB_STORE } from '../../content/tokens.js';
import { VolumeRegistry } from '../../content/volume-registry.js';
import { DatabaseService } from '../../platform/database.js';
import { AppError } from '../../platform/errors.js';
import { baseName } from '../mime.js';
import { emptyTally, stamp, type AdapterContext, type CaptureAdapter, type PollTally } from './types.js';
import { SETTLE_MS } from './directory.adapter.js';

/**
 * S3 inbox (T10.21): objects under `tenants/<tenant>/inbox/<config.prefix>/` of the staging volume. Handled objects are copied
 * to `processed/<timestamp>-<name>` below the prefix and deleted, so they are never taken twice.
 */
@Injectable()
export class S3PrefixAdapter implements CaptureAdapter {
  constructor(
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    private readonly volumes: VolumeRegistry,
    private readonly database: DatabaseService,
  ) {}

  async poll({ source, ingest }: AdapterContext): Promise<PollTally> {
    if (source.config.kind !== 's3_prefix') throw new AppError('INTERNAL', 'not an s3_prefix source');
    const staging = await this.database.db.tx({ tenantId: source.tenantId }, (trx) => this.volumes.forRole(trx, 'staging'));
    const keys = tenantKeys(source.tenantId, staging.prefix ? { volumePrefix: staging.prefix } : {});
    const segments = source.config.prefix.split('/');
    const root = `${keys.path('inbox', ...segments)}/`;
    const tally = emptyTally();
    let firstError: unknown;
    for (const obj of await this.store.list(staging.bucket, root, { limit: 500 })) {
      const rest = obj.key.slice(root.length);
      if (!rest || rest.includes('/') || rest.startsWith('.') || obj.size === 0) continue;
      if (obj.lastModified && Date.now() - obj.lastModified.getTime() < SETTLE_MS) continue;
      try {
        const body = await this.store.get({ bucket: staging.bucket, key: obj.key });
        const data = await readAll(body.body);
        const res = await ingest.ingestFile(source, { filename: baseName(rest), data, itemKey: `${rest}|${obj.size}|${obj.lastModified?.getTime() ?? 0}` });
        if (res.status === 'skipped') tally.skipped++;
        else tally.ingested++;
        await this.store.copy({ bucket: staging.bucket, key: obj.key }, { bucket: staging.bucket, key: keys.path('inbox', ...segments, 'processed', `${stamp()}-${rest.replace(/[^A-Za-z0-9._=-]/g, '_')}`) });
        await this.store.delete({ bucket: staging.bucket, key: obj.key });
      } catch (e) {
        tally.failed++;
        firstError ??= e;
      }
    }
    if (firstError) throw Object.assign(firstError instanceof Error ? firstError : new Error(String(firstError)), { tally });
    return tally;
  }
}
