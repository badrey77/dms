/**
 * @dms/db/platform: Db.platformTx on the `dms_platform` pool (BYPASSRLS, narrow grants).
 *
 * Only packages/core/src/tenancy may import this module (dependency-cruiser rule
 * `platform-tx-only-from-tenancy`, D-33). Everything else goes through Db.tx in a tenant context.
 */
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import { createPool, type PoolConfig } from '../db.js';
import type { DB } from '../generated/db.js';

export type PlatformTx = Transaction<DB>;

export class PlatformDb {
  readonly #kysely: Kysely<DB>;

  private constructor(kysely: Kysely<DB>) {
    this.#kysely = kysely;
  }

  /** Connect as `dms_platform`. */
  static connect(cfg: PoolConfig): PlatformDb {
    const pool = createPool({ applicationName: 'dms-platform', ...cfg });
    return new PlatformDb(new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }));
  }

  /** Platform-level transaction: no tenant context, RLS bypassed. Keep the work narrow. */
  async platformTx<T>(fn: (trx: PlatformTx) => Promise<T>): Promise<T> {
    return this.#kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.platform', 'on', true)`.execute(trx);
      return fn(trx);
    });
  }

  async destroy(): Promise<void> {
    await this.#kysely.destroy();
  }
}
