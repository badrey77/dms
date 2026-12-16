import { Injectable } from '@nestjs/common';
import { PlatformDbService } from './platform-db.js';

const TTL_MS = 60_000;

/** `tenant.kms_key_ref` by tenant id, cached for 60 s: the storage layer asks on every write (T7.20). */
@Injectable()
export class TenantKeyRefs {
  readonly #cache = new Map<string, { until: number; ref: string | null }>();

  constructor(private readonly platform: PlatformDbService) {}

  async refOf(tenantId: string): Promise<string | null> {
    const hit = this.#cache.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.ref;
    const row = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant').select('kms_key_ref').where('id', '=', tenantId).executeTakeFirst(),
    );
    const ref = row?.kms_key_ref ?? null;
    this.#cache.set(tenantId, { until: Date.now() + TTL_MS, ref });
    return ref;
  }
}
