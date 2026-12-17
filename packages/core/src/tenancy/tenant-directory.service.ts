import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { sql } from '@dms/db';
import { ENV } from '../platform/tokens.js';
import { PlatformDbService } from './platform-db.js';
import type { ResolvedTenant, TenantStatus } from './types.js';

/** How long an unknown host stays cached (still bounds DB lookups for random hosts). */
const NEGATIVE_TTL_MS = 5_000;

export type HostResolution =
  | { kind: 'platform' }
  | { kind: 'tenant'; tenant: ResolvedTenant }
  | { kind: 'unknown' };

/**
 * Host → tenant lookup through `tenant_domain` (D-35), cached for TENANT_CACHE_TTL_SECONDS (60 s).
 * Negative results are cached too (5 s), so random hosts cannot hammer the database.
 */
@Injectable()
export class TenantDirectory {
  readonly #cache = new Map<string, { until: number; value: ResolvedTenant | null }>();
  readonly #ttlMs: number;
  readonly #platformHost: string;

  constructor(
    private readonly platform: PlatformDbService,
    @Inject(ENV) env: Env,
  ) {
    this.#ttlMs = env.TENANT_CACHE_TTL_SECONDS * 1000;
    this.#platformHost = `platform.${env.BASE_DOMAIN}`.toLowerCase();
  }

  /** Normalize a Host header: lowercase, no port, no trailing dot. */
  static normalizeHost(host: string | undefined): string {
    if (!host) return '';
    let h = host.trim().toLowerCase();
    if (h.startsWith('[')) return h; // IPv6 literal: never a tenant
    h = h.replace(/:\d+$/, '').replace(/\.$/, '');
    return h;
  }

  async resolveHost(rawHost: string | undefined): Promise<HostResolution> {
    const host = TenantDirectory.normalizeHost(rawHost);
    if (!host) return { kind: 'unknown' };
    if (host === this.#platformHost) return { kind: 'platform' };
    const tenant = await this.byDomain(host);
    return tenant ? { kind: 'tenant', tenant } : { kind: 'unknown' };
  }

  async byDomain(domain: string): Promise<ResolvedTenant | null> {
    const hit = this.#cache.get(domain);
    if (hit && hit.until > Date.now()) return hit.value;
    const row = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('tenant_domain as d')
        .innerJoin('tenant as t', 't.id', 'd.tenant_id')
        .select(['t.id', 't.slug', 't.name', 't.status', 't.oidc_issuer', 't.oidc_client_id', 't.oidc_client_secret_ref', sql<unknown>`t.settings - 'branding'`.as('settings')])
        .where('d.domain', '=', domain)
        .executeTakeFirst(),
    );
    const value = row ? toResolved(row) : null;
    // Misses are cached briefly only: a tenant provisioned by another process (the CLI) shows up within seconds.
    const ttl = value ? this.#ttlMs : Math.min(this.#ttlMs, NEGATIVE_TTL_MS);
    if (ttl > 0) this.#cache.set(domain, { until: Date.now() + ttl, value });
    return value;
  }

  async bySlug(slug: string): Promise<ResolvedTenant | null> {
    const row = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('tenant as t')
        .select(['t.id', 't.slug', 't.name', 't.status', 't.oidc_issuer', 't.oidc_client_id', 't.oidc_client_secret_ref', sql<unknown>`t.settings - 'branding'`.as('settings')])
        .where('t.slug', '=', slug)
        .executeTakeFirst(),
    );
    return row ? toResolved(row) : null;
  }

  async byId(id: string): Promise<ResolvedTenant | null> {
    const row = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('tenant as t')
        .select(['t.id', 't.slug', 't.name', 't.status', 't.oidc_issuer', 't.oidc_client_id', 't.oidc_client_secret_ref', sql<unknown>`t.settings - 'branding'`.as('settings')])
        .where('t.id', '=', id)
        .executeTakeFirst(),
    );
    return row ? toResolved(row) : null;
  }

  /**
   * Ids of the tenants that run work (`active`). Implements @dms/queue's `ActiveTenantProvider`
   * (platform cron fan-out, D-34); not cached (one small platform query per tick).
   */
  async listActiveTenantIds(): Promise<string[]> {
    const rows = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant').select('id').where('status', '=', 'active').orderBy('id').execute(),
    );
    return rows.map((r) => r.id);
  }

  /** Active tenants with their settings (CLIs such as `audit:verify`). */
  async listActive(): Promise<ResolvedTenant[]> {
    const rows = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('tenant as t')
        .select(['t.id', 't.slug', 't.name', 't.status', 't.oidc_issuer', 't.oidc_client_id', 't.oidc_client_secret_ref', sql<unknown>`t.settings - 'branding'`.as('settings')])
        .where('t.status', '=', 'active')
        .orderBy('t.slug')
        .execute(),
    );
    return rows.map(toResolved);
  }

  readonly #suspended = new Map<string, { until: number; value: boolean }>();

  /** Suspended tenants defer their background jobs (T7.06); cached 5 s. */
  async isSuspended(tenantId: string): Promise<boolean> {
    const hit = this.#suspended.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.value;
    const row = await this.platform.platformTx((trx) => trx.selectFrom('tenant').select('status').where('id', '=', tenantId).executeTakeFirst());
    const value = row?.status === 'suspended';
    this.#suspended.set(tenantId, { until: Date.now() + 5_000, value });
    return value;
  }

  readonly #concurrency = new Map<string, { until: number; value: number | null }>();

  /** `tenant_quota.ingest_concurrency` (fair share of the worker, T7.21); cached 15 s. */
  async ingestConcurrency(tenantId: string): Promise<number | null> {
    const hit = this.#concurrency.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.value;
    const row = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant_quota').select('ingest_concurrency').where('tenant_id', '=', tenantId).executeTakeFirst(),
    );
    const value = row?.ingest_concurrency ?? null;
    this.#concurrency.set(tenantId, { until: Date.now() + 15_000, value });
    return value;
  }

  /** Drop cached entries (after provisioning, suspension, domain changes). */
  invalidate(): void {
    this.#cache.clear();
    this.#suspended.clear();
    this.#concurrency.clear();
  }
}

function toResolved(row: {
  id: string;
  slug: string;
  name: string;
  status: string;
  oidc_issuer: string | null;
  oidc_client_id: string | null;
  oidc_client_secret_ref: string | null;
  settings?: unknown;
}): ResolvedTenant {
  const settings = (row.settings && typeof row.settings === 'object' ? row.settings : {}) as Record<string, unknown>;
  const adminEmail = typeof settings.adminEmail === 'string' && settings.adminEmail ? settings.adminEmail.toLowerCase() : null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status as TenantStatus,
    oidc:
      row.oidc_issuer && row.oidc_client_id && row.oidc_client_secret_ref
        ? { issuer: row.oidc_issuer, clientId: row.oidc_client_id, clientSecretRef: row.oidc_client_secret_ref }
        : null,
    adminEmail,
  };
}
