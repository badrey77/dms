/**
 * @dms/db/relay: transactions on the `dms_relay` pool (BYPASSRLS; grants: outbox_event SELECT / UPDATE (published_at,
 * attempts) / DELETE, audit_event SELECT, audit_seal INSERT, pgboss). Used by the outbox relay only
 * (dependency-cruiser rule `relay-tx-only-from-events`, D-33/D-34): it reads every tenant's outbox in one query and
 * enqueues the consumer jobs in the same transaction.
 */
import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { createPool, type PoolConfig } from '../db.js';
import type { DB } from '../generated/db.js';

export type RelayTx = Transaction<DB>;

export class RelayDb {
  readonly #kysely: Kysely<DB>;

  private constructor(kysely: Kysely<DB>) {
    this.#kysely = kysely;
  }

  /** Connect as `dms_relay`. */
  static connect(cfg: PoolConfig): RelayDb {
    return new RelayDb(new Kysely<DB>({ dialect: new PostgresDialect({ pool: createPool({ applicationName: 'dms-relay', max: 2, ...cfg }) }) }));
  }

  /** A cross-tenant transaction (no tenant context; RLS bypassed by the role). Keep it to outbox work. */
  relayTx<T>(fn: (trx: RelayTx) => Promise<T>): Promise<T> {
    return this.#kysely.transaction().execute(fn);
  }

  async destroy(): Promise<void> {
    await this.#kysely.destroy();
  }
}
