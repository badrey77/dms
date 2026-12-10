/** @dms/db: SQL migrations, Kysely, tenant-aware Db.tx (T0.05). Db.platformTx lives in `@dms/db/platform`. */
export {
  Db,
  MissingTenantContextError,
  assertTenantContext,
  createPool,
  type PoolConfig,
  type TenantContext,
  type TenantTxRunner,
  type Tx,
  type TxOptions,
} from './db.js';
export { migrate, loadMigrations, checksum, MigrationError, MIGRATIONS_DIR, type Migration, type MigrateOptions } from './migrate.js';
export { PLATFORM_TABLES } from './tables.js';
export type * from './generated/db.js';
export { sql } from 'kysely';
