import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './generated/db.js';

/** Who the current unit of work runs for. Required by every tenant query (D-33). */
export interface TenantContext {
  tenantId: string;
  userId?: string;
}

/** A tenant-scoped transaction. RLS limits it to `ctx.tenantId`. */
export type Tx = Transaction<DB>;

export interface TxOptions {
  /** Read-only requests run in a read-only transaction. */
  readOnly?: boolean;
}

/**
 * The shape other packages code against (e.g. the @dms/queue worker wrapper opens the job's tenant
 * transaction through it). {@link Db} implements it.
 */
export interface TenantTxRunner<TTx = Tx> {
  tx<T>(ctx: TenantContext, fn: (trx: TTx) => Promise<T>): Promise<T>;
}

export class MissingTenantContextError extends Error {
  override name = 'MissingTenantContextError';
  constructor(detail = 'Db.tx requires a TenantContext with a tenantId') {
    super(detail);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertTenantContext(ctx: TenantContext | undefined | null): asserts ctx is TenantContext {
  if (!ctx || typeof ctx.tenantId !== 'string' || !UUID_RE.test(ctx.tenantId)) {
    throw new MissingTenantContextError();
  }
  if (ctx.userId !== undefined && !UUID_RE.test(ctx.userId)) {
    throw new MissingTenantContextError('TenantContext.userId must be a UUID when set');
  }
}

export interface PoolConfig {
  connectionString: string;
  max?: number;
  applicationName?: string;
}

export function createPool(cfg: PoolConfig): pg.Pool {
  return new pg.Pool({
    connectionString: cfg.connectionString,
    max: cfg.max ?? 10,
    application_name: cfg.applicationName ?? 'dms',
  });
}

/**
 * Tenant-aware database access (D-33). The only way to run a query is inside {@link Db.tx}, whose first
 * statement sets `app.tenant_id` / `app.user_id` transaction-locally, so RLS applies and pooled
 * connections never leak a tenant.
 */
export class Db implements TenantTxRunner {
  readonly #kysely: Kysely<DB>;
  readonly #pool: pg.Pool | undefined;

  private constructor(kysely: Kysely<DB>, pool?: pg.Pool) {
    this.#kysely = kysely;
    this.#pool = pool;
  }

  /** Connect with a tenant role (dms_api or dms_worker; never an owner or BYPASSRLS role). */
  static connect(cfg: PoolConfig): Db {
    const pool = createPool(cfg);
    return new Db(new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }), pool);
  }

  /** For tests and adapters that bring their own Kysely instance. */
  static fromKysely(kysely: Kysely<DB>): Db {
    return new Db(kysely);
  }

  async tx<T>(ctx: TenantContext, fn: (trx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
    assertTenantContext(ctx);
    let builder = this.#kysely.transaction();
    if (opts.readOnly) builder = builder.setAccessMode('read only');
    return builder.execute(async (trx) => {
      await sql`select set_config('app.tenant_id', ${ctx.tenantId}, true), set_config('app.user_id', ${ctx.userId ?? ''}, true)`.execute(
        trx,
      );
      return fn(trx);
    });
  }

  /** Liveness probe for /health/ready. Reads no table. */
  async ping(): Promise<void> {
    await sql`select 1`.execute(this.#kysely);
  }

  async destroy(): Promise<void> {
    await this.#kysely.destroy();
    if (this.#pool && !this.#pool.ended) await this.#pool.end().catch(() => undefined);
  }
}
