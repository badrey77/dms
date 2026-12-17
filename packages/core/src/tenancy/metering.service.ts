import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { MeterResult } from '@dms/contracts';
import { TenantUsageReported, createEvent } from '@dms/contracts/events';
import { sql } from '@dms/db';
import { DatabaseService } from '../platform/database.js';
import { ENV } from '../platform/tokens.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.js';
import { QuotaService } from './quota.service.js';

/** Header carrying `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with USAGE_WEBHOOK_SECRET>`. */
export const SIGNATURE_HEADER = 'x-dms-signature';

export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/**
 * Usage metering (T7.05, D-38): one `tenant_usage_daily` row per tenant and UTC day (storage, documents, users, active
 * users, ingest jobs; `api_calls` is added to by the API), then one signed `tenant.usage_reported` webhook per tenant
 * to USAGE_WEBHOOK_URL. Re-running a day recomputes the row and sends the webhook again (receivers dedupe on the
 * `x-dms-delivery` id or on tenantId+day).
 */
@Injectable()
export class MeteringService {
  readonly #log = new Logger('Metering');

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly quotas: QuotaService,
    private readonly audit: PlatformAuditService,
  ) {}

  async meterAll(day = new Date().toISOString().slice(0, 10)): Promise<MeterResult> {
    await this.quotas.flushCalls().catch(() => undefined);
    const tenants = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant').select(['id', 'slug', 'plan']).where('status', 'in', ['active', 'suspended']).orderBy('slug').execute(),
    );
    let reported = 0;
    let failed = 0;
    for (const t of tenants) {
      try {
        const payload = await this.meterOne(t, day);
        await this.quotas.warnIfNeeded(t.id).catch((e: Error) => this.#log.warn(`quota warning for ${t.slug} failed: ${e.message}`));
        if (this.env.USAGE_WEBHOOK_URL) {
          await this.deliver(payload);
          await this.platform.platformTx((trx) => trx.updateTable('tenant_usage_daily').set({ reported_at: sql<Date>`now()` }).where('tenant_id', '=', t.id).where('day', '=', sql<Date>`${day}::date`).execute());
        }
        reported++;
      } catch (e) {
        failed++;
        this.#log.warn(`metering ${t.slug} failed: ${(e as Error).message}`);
      }
    }
    await this.audit.record(undefined, { action: 'usage.metered', details: { day, tenants: tenants.length, reported, failed, webhook: Boolean(this.env.USAGE_WEBHOOK_URL) } });
    return { day, tenants: tenants.length, reported, failed, webhook: Boolean(this.env.USAGE_WEBHOOK_URL) };
  }

  private async meterOne(t: { id: string; slug: string; plan: string }, day: string) {
    const snap = await this.quotas.snapshot(t.id);
    const { activeUsers, ingestJobs } = await this.database.db.tx({ tenantId: t.id }, async (trx) => {
      const a = await sql<{ n: string }>`select count(*)::text as n from "user" where last_login_at >= ${day}::date and last_login_at < ${day}::date + 1`.execute(trx);
      const j = await sql<{ n: string }>`select count(*)::text as n from ingest_job where created_at >= ${day}::date and created_at < ${day}::date + 1`.execute(trx);
      return { activeUsers: Number(a.rows[0]?.n ?? 0), ingestJobs: Number(j.rows[0]?.n ?? 0) };
    });
    const row = await this.platform.platformTx(async (trx) => {
      await trx
        .insertInto('tenant_usage_daily')
        .values({
          tenant_id: t.id,
          day,
          storage_bytes: String(snap.storageBytes),
          documents: String(snap.documents),
          users_total: snap.users,
          active_users: activeUsers,
          ocr_pages: snap.ocrPagesThisMonth,
          ingest_jobs: ingestJobs,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'day']).doUpdateSet({
            storage_bytes: String(snap.storageBytes),
            documents: String(snap.documents),
            users_total: snap.users,
            active_users: activeUsers,
            ocr_pages: snap.ocrPagesThisMonth,
            ingest_jobs: ingestJobs,
            updated_at: sql<Date>`now()`,
          }),
        )
        .execute();
      return trx.selectFrom('tenant_usage_daily').select('api_calls').where('tenant_id', '=', t.id).where('day', '=', sql<Date>`${day}::date`).executeTakeFirstOrThrow();
    });
    return {
      tenantId: t.id,
      slug: t.slug,
      plan: t.plan,
      day,
      storageBytes: snap.storageBytes,
      documents: snap.documents,
      users: snap.users,
      activeUsers,
      ocrPages: snap.ocrPagesThisMonth,
      ingestJobs,
      apiCalls: Number(row.api_calls),
    };
  }

  private async deliver(payload: { tenantId: string; slug: string; plan: string; day: string; storageBytes: number; documents: number; users: number; activeUsers: number; ocrPages: number; ingestJobs: number; apiCalls: number }): Promise<void> {
    const event = createEvent(TenantUsageReported, { tenantId: payload.tenantId, actor: { type: 'system', id: null }, aggregateId: payload.tenantId, payload });
    const body = JSON.stringify(event);
    const res = await fetch(this.env.USAGE_WEBHOOK_URL!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dms-event': 'tenant.usage_reported',
        'x-dms-delivery': randomUUID(),
        [SIGNATURE_HEADER]: signWebhook(this.env.USAGE_WEBHOOK_SECRET, body),
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`webhook answered ${res.status}`);
  }
}

