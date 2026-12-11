import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { sql, type Tx } from '@dms/db';
import { DatabaseService } from '../platform/database.js';

/** D-28: principal-set and readable-ACL caches live 60 s and are flushed by `NOTIFY acl_cache`. */
export const ACL_CACHE_TTL_MS = 60_000;
export const ACL_CACHE_CHANNEL = 'acl_cache';

interface Entry<T> {
  until: number;
  value: T;
}

/**
 * Tenant-keyed caches (D-37: keys are `tenant:<id>:…`) for authorization, invalidated across API/worker instances
 * through Postgres `LISTEN/NOTIFY acl_cache` (payload `{"tenantId","userId"|null}`; userId null = the whole tenant).
 * Writers call {@link notify} inside their transaction: the notification is delivered on commit, and the local
 * instance is flushed right away (and again when its own notification arrives).
 */
@Injectable()
export class AclCache implements OnModuleInit, OnModuleDestroy {
  readonly #log = new Logger('AclCache');
  readonly #entries = new Map<string, Entry<unknown>>();
  #stop: (() => Promise<void>) | undefined;
  /** Notifications received (tests). */
  received = 0;

  constructor(private readonly database: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    try {
      this.#stop = await this.database.db.listen(
        ACL_CACHE_CHANNEL,
        (payload) => {
          this.received += 1;
          try {
            const p = JSON.parse(payload) as { tenantId?: string; userId?: string | null };
            if (p.tenantId) this.invalidate(p.tenantId, p.userId ?? null);
          } catch {
            this.#entries.clear();
          }
        },
        () => this.#entries.clear(),
      );
    } catch (e) {
      // Without the listener, entries still expire after 60 s.
      this.#log.warn(`LISTEN ${ACL_CACHE_CHANNEL} failed: ${(e as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.#stop?.();
  }

  get<T>(key: string): T | undefined {
    const e = this.#entries.get(key);
    if (!e) return undefined;
    if (e.until <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return e.value as T;
  }

  set<T>(key: string, value: T): void {
    if (this.#entries.size > 50_000) this.#entries.clear();
    this.#entries.set(key, { until: Date.now() + ACL_CACHE_TTL_MS, value });
  }

  /** Flush a user's entries, or the whole tenant's when userId is null. */
  invalidate(tenantId: string, userId: string | null): void {
    const prefix = `tenant:${tenantId}:`;
    for (const k of this.#entries.keys()) {
      if (!k.startsWith(prefix)) continue;
      // Readable-ACL sets depend on every ACL of the tenant: flushed on any change.
      if (userId === null || k.startsWith(`${prefix}user:${userId}`) || k.startsWith(`${prefix}readable:`)) this.#entries.delete(k);
    }
  }

  /** In the writer's transaction: NOTIFY on commit, flush locally now. */
  async notify(trx: Tx, tenantId: string, userId: string | null = null): Promise<void> {
    this.invalidate(tenantId, userId);
    await sql`select pg_notify(${ACL_CACHE_CHANNEL}, ${JSON.stringify({ tenantId, userId })})`.execute(trx);
  }

  static userKey(tenantId: string, userId: string): string {
    return `tenant:${tenantId}:user:${userId}`;
  }

  static readableKey(tenantId: string, principalSetKey: string, required: number): string {
    return `tenant:${tenantId}:readable:${required}:${principalSetKey}`;
  }
}
