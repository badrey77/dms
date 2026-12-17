import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Plan, QuotaOverrides, QuotaValues, TenantUsage, UsageSnapshot } from '@dms/contracts';
import { TenantQuotaWarning } from '@dms/contracts/events';
import { sql } from '@dms/db';
import type { PlatformTx } from '@dms/db/platform';
import { DatabaseService } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { AppError } from '../platform/errors.js';
import { PlatformDbService } from './platform-db.js';
import { storageUsedBytes } from './quota-check.js';

export const WARN_AT = 0.8;

/** QuotaValues key -> tenant_quota column. */
const COLUMNS = {
  storageBytes: 'storage_bytes',
  documents: 'documents',
  users: 'users',
  ocrPagesPerMonth: 'ocr_pages_per_month',
  maxFileBytes: 'max_file_bytes',
  filesPerBatch: 'files_per_batch',
  ingestConcurrency: 'ingest_concurrency',
  apiRatePerMinute: 'api_rate_per_minute',
} as const satisfies Record<keyof QuotaValues, string>;

const METERED = ['storageBytes', 'documents', 'users', 'ocrPagesPerMonth'] as const;

const DEFAULTS: QuotaValues = {
  storageBytes: null,
  documents: null,
  users: null,
  ocrPagesPerMonth: null,
  maxFileBytes: 2147483648,
  filesPerBatch: 500,
  ingestConcurrency: 4,
  apiRatePerMinute: 1200,
};

export function mergeQuota(plan: Partial<QuotaValues>, overrides: QuotaOverrides): QuotaValues {
  return { ...DEFAULTS, ...plan, ...overrides } as QuotaValues;
}

interface Bucket {
  tokens: number;
  at: number;
}

/**
 * Plans, per-tenant overrides, usage and enforcement helpers (T7.04, D-38).
 *
 * `tenant_quota` holds the *effective* quota (plan values + the overrides recorded in `overrides`), so storage and
 * file-size checks in tenant transactions read it through the `tenant_upload_limits` view. Rate limiting is a
 * per-process token bucket per tenant (capacity = `apiRatePerMinute`); API calls are counted per tenant and day and
 * flushed to `tenant_usage_daily` every 20 s.
 */
@Injectable()
export class QuotaService implements OnModuleInit, OnModuleDestroy {
  readonly #log = new Logger('Quota');
  readonly #buckets = new Map<string, Bucket>();
  readonly #rates = new Map<string, { until: number; perMinute: number }>();
  readonly #calls = new Map<string, number>();
  #timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.#timer = setInterval(() => void this.flushCalls().catch((e: Error) => this.#log.warn(`api call flush failed: ${e.message}`)), 20_000);
    this.#timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    // Best effort and bounded: the pools may already be closing.
    await Promise.race([this.flushCalls().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 2000).unref())]);
  }

  // ---- plans ----

  async plans(): Promise<Plan[]> {
    const rows = await this.platform.platformTx((trx) => trx.selectFrom('tenant_plan').selectAll().orderBy('sort_order').execute());
    return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, quota: mergeQuota(r.quota as Partial<QuotaValues>, {}) }));
  }

  async plan(id: string): Promise<Plan> {
    const p = (await this.plans()).find((x) => x.id === id);
    if (!p) throw new AppError('VALIDATION_FAILED', `Unknown plan "${id}"`, { errors: [{ path: 'plan', message: 'unknown plan' }] });
    return p;
  }

  /** Write the effective quota of a tenant: plan values, then the overrides (inside the caller's platform tx). */
  async apply(trx: PlatformTx, tenantId: string, plan: Plan, overrides: QuotaOverrides): Promise<QuotaValues> {
    const q = mergeQuota(plan.quota, overrides);
    const set = Object.fromEntries(Object.entries(COLUMNS).map(([k, col]) => [col, q[k as keyof QuotaValues]]));
    await trx
      .insertInto('tenant_quota')
      .values({ tenant_id: tenantId, ...set, overrides: JSON.stringify(overrides) })
      .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ ...set, overrides: JSON.stringify(overrides) }))
      .execute();
    this.#rates.delete(tenantId);
    return q;
  }

  async overridesOf(tenantId: string): Promise<QuotaOverrides> {
    const r = await this.platform.platformTx((trx) => trx.selectFrom('tenant_quota').select('overrides').where('tenant_id', '=', tenantId).executeTakeFirst());
    return (r?.overrides ?? {}) as QuotaOverrides;
  }

  async effective(tenantId: string): Promise<QuotaValues> {
    const r = await this.platform.platformTx((trx) => trx.selectFrom('tenant_quota').selectAll().where('tenant_id', '=', tenantId).executeTakeFirst());
    if (!r) return DEFAULTS;
    const out = {} as Record<string, number | null>;
    for (const [k, col] of Object.entries(COLUMNS)) {
      const v = r[col as keyof typeof r];
      out[k] = v == null ? null : Number(v);
    }
    return out as unknown as QuotaValues;
  }

  // ---- usage ----

  /** Current usage, measured inside the tenant (RLS applies). */
  async snapshot(tenantId: string): Promise<UsageSnapshot> {
    return this.database.db.tx({ tenantId }, async (trx) => {
      const storageBytes = await storageUsedBytes(trx);
      const docs = await sql<{ n: string }>`select count(*)::text as n from document where deleted_at is null`.execute(trx);
      const users = await sql<{ n: string }>`select count(*)::text as n from "user" where status = 'active'`.execute(trx);
      // OCR pages of the month: one `ocr_words` rendition per page read by the sidecar `/ocr` (T8.21).
      const ocr = await sql<{ n: string }>`
        select count(*)::text as n from rendition
        where kind = 'ocr_words' and produced_by = 'imaging/ocr' and created_at >= date_trunc('month', now())`.execute(trx);
      return {
        storageBytes,
        documents: Number(docs.rows[0]?.n ?? 0),
        users: Number(users.rows[0]?.n ?? 0),
        ocrPagesThisMonth: Number(ocr.rows[0]?.n ?? 0),
      };
    });
  }

  async tenantUsage(tenantId: string): Promise<TenantUsage> {
    const [t, quota, usage] = await Promise.all([
      this.platform.platformTx((trx) =>
        trx
          .selectFrom('tenant as t')
          .innerJoin('tenant_plan as p', 'p.id', 't.plan')
          .select(['t.plan', 'p.name'])
          .where('t.id', '=', tenantId)
          .executeTakeFirstOrThrow(),
      ),
      this.effective(tenantId),
      this.snapshot(tenantId),
    ]);
    const used: Record<(typeof METERED)[number], number> = {
      storageBytes: usage.storageBytes,
      documents: usage.documents,
      users: usage.users,
      ocrPagesPerMonth: usage.ocrPagesThisMonth,
    };
    return {
      plan: t.plan,
      planName: t.name,
      usage,
      quota,
      warnAt: WARN_AT,
      meters: METERED.map((metric) => {
        const limit = quota[metric];
        const ratio = limit == null || limit === 0 ? null : used[metric] / limit;
        return { metric, used: used[metric], limit, ratio, warning: ratio != null && ratio >= WARN_AT, exceeded: ratio != null && ratio >= 1 };
      }),
    };
  }

  /**
   * 80% warning (D-38): emits `tenant.quota_warning` once per metric until usage falls back under the threshold
   * (the OCR meter re-arms each month). Called by the metering job.
   */
  async warnIfNeeded(tenantId: string): Promise<string[]> {
    const usage = await this.tenantUsage(tenantId);
    const row = await this.platform.platformTx((trx) => trx.selectFrom('tenant_quota').select('warned').where('tenant_id', '=', tenantId).executeTakeFirst());
    const warned = { ...((row?.warned ?? {}) as Record<string, string>) };
    const month = new Date().toISOString().slice(0, 7);
    const emitted: string[] = [];
    for (const m of usage.meters) {
      const key = m.metric === 'ocrPagesPerMonth' ? month : 'on';
      if (!m.warning || m.limit == null) {
        delete warned[m.metric];
        continue;
      }
      if (warned[m.metric] === key) continue;
      await this.database.db.tx({ tenantId }, (trx) =>
        this.outbox.emit(trx, TenantQuotaWarning, {
          aggregateId: tenantId,
          actor: { type: 'system', id: null },
          payload: { metric: m.metric, used: m.used, limit: m.limit!, ratio: m.ratio ?? 0 },
        }),
      );
      warned[m.metric] = key;
      emitted.push(m.metric);
    }
    await this.platform.platformTx((trx) => trx.updateTable('tenant_quota').set({ warned: JSON.stringify(warned) }).where('tenant_id', '=', tenantId).execute());
    return emitted;
  }

  // ---- rate limiting and API call counting ----

  /** Token bucket per tenant. Returns the seconds to wait when the bucket is empty, else 0. */
  async consume(tenantId: string): Promise<number> {
    const perMinute = await this.rateOf(tenantId);
    const now = Date.now();
    const b = this.#buckets.get(tenantId) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    this.#calls.set(tenantId, (this.#calls.get(tenantId) ?? 0) + 1);
    if (b.tokens < 1) {
      this.#buckets.set(tenantId, b);
      return Math.max(1, Math.ceil(((1 - b.tokens) / perMinute) * 60));
    }
    b.tokens -= 1;
    this.#buckets.set(tenantId, b);
    return 0;
  }

  private async rateOf(tenantId: string): Promise<number> {
    const hit = this.#rates.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.perMinute;
    const perMinute = (await this.effective(tenantId)).apiRatePerMinute;
    this.#rates.set(tenantId, { until: Date.now() + 30_000, perMinute });
    return perMinute;
  }

  async flushCalls(): Promise<void> {
    if (!this.#calls.size) return;
    const batch = [...this.#calls];
    this.#calls.clear();
    const day = new Date().toISOString().slice(0, 10);
    await this.platform.platformTx(async (trx) => {
      for (const [tenantId, n] of batch) {
        await trx
          .insertInto('tenant_usage_daily')
          .values({ tenant_id: tenantId, day, api_calls: String(n) })
          .onConflict((oc) => oc.columns(['tenant_id', 'day']).doUpdateSet({ api_calls: sql`tenant_usage_daily.api_calls + ${n}` }))
          .execute();
      }
    });
  }
}
