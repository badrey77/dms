import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@dms/config';
import { PlatformDb, type PlatformTx } from '@dms/db/platform';
import { ENV } from '../platform/tokens.js';

/**
 * The dms_platform pool (BYPASSRLS). Lives in core/tenancy and is not exported from @dms/core:
 * other contexts reach platform data only through tenancy services (D-33).
 */
@Injectable()
export class PlatformDbService implements OnModuleDestroy {
  readonly #db: PlatformDb;

  constructor(@Inject(ENV) env: Env) {
    this.#db = PlatformDb.connect({ connectionString: env.DATABASE_URL_PLATFORM, max: 4 });
  }

  platformTx<T>(fn: (trx: PlatformTx) => Promise<T>): Promise<T> {
    return this.#db.platformTx(fn);
  }

  async onModuleDestroy(): Promise<void> {
    await this.#db.destroy();
  }
}
