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
  readonly #cfg: PoolConfig | undefined;
  readonly #listeners = new Set<pg.Client>();

  private constructor(kysely: Kysely<DB>, pool?: pg.Pool, cfg?: PoolConfig) {
    this.#kysely = kysely;
    this.#pool = pool;
    this.#cfg = cfg;
  }

  /** Connect with a tenant role (dms_api or dms_worker; never an owner or BYPASSRLS role). */
  static connect(cfg: PoolConfig): Db {
    const pool = createPool(cfg);
    return new Db(new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }), pool, cfg);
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

  /**
   * `LISTEN <channel>` on a dedicated connection (cache invalidation broadcasts, D-28). Reads no table, so it needs
   * no tenant. Reconnects with backoff after a connection loss (and calls `onReconnect`, as notifications may have
   * been missed). Returns a function that stops listening. Not available on `fromKysely` instances.
   */
  async listen(channel: string, onMessage: (payload: string) => void, onReconnect?: () => void): Promise<() => Promise<void>> {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(channel)) throw new Error(`invalid channel ${channel}`);
    const cfg = this.#cfg;
    if (!cfg) throw new Error('Db.listen needs a Db created with Db.connect');
    let stopped = false;
    let client: pg.Client | undefined;
    const connect = async (attempt: number): Promise<void> => {
      if (stopped) return;
      const c = new pg.Client({ connectionString: cfg.connectionString, application_name: `${cfg.applicationName ?? 'dms'}-listen` });
      c.on('notification', (n) => {
        if (n.channel === channel) onMessage(n.payload ?? '');
      });
      c.on('error', () => undefined);
      try {
        await c.connect();
        await c.query(`LISTEN ${channel}`);
        client = c;
        this.#listeners.add(c);
        c.on('end', () => {
          this.#listeners.delete(c);
          if (stopped) return;
          const t = setTimeout(() => void connect(1).then(() => onReconnect?.()).catch(() => undefined), Math.min(30_000, 500 * 2 ** attempt));
          t.unref?.();
        });
      } catch (e) {
        await c.end().catch(() => undefined);
        if (attempt === 0) throw e;
        if (!stopped) setTimeout(() => void connect(attempt + 1).then(() => onReconnect?.()).catch(() => undefined), Math.min(30_000, 500 * 2 ** attempt)).unref?.();
      }
    };
    await connect(0);
    return async () => {
      stopped = true;
      const c = client;
      if (c) {
        this.#listeners.delete(c);
        await c.end().catch(() => undefined);
      }
    };
  }

  async destroy(): Promise<void> {
    for (const c of this.#listeners) await c.end().catch(() => undefined);
    this.#listeners.clear();
    await this.#kysely.destroy();
    if (this.#pool && !this.#pool.ended) await this.#pool.end().catch(() => undefined);
  }
}
