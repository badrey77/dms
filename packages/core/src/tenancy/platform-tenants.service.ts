import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  CreateTenant,
  PlatformTenant,
  PlatformTenantDetail,
  UpdatePlatformTenant,
  UsageDay,
} from '@dms/contracts';
import { TenantReactivated, TenantSuspended } from '@dms/contracts/events';
import type { Env } from '@dms/config';
import { sql } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { DatabaseService } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { KeycloakAdmin } from './keycloak-admin.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.js';
import { ProvisioningService } from './provisioning.service.js';
import { PLATFORM_PROVISION, PROVISION_RETRY_LIMIT } from './queues.js';
import { QuotaService } from './quota.service.js';
import { TenantDirectory } from './tenant-directory.service.js';

type Row = {
  id: string;
  slug: string;
  name: string;
  status: PlatformTenant['status'];
  plan: string;
  created_at: Date;
  settings: unknown;
  provision_steps: unknown;
  provision_attempts: number;
  provision_error: string | null;
  suspended_at: Date | null;
  suspended_reason: string | null;
};

/**
 * What `/platform/v1/tenants` does (T7.01, T7.02, T7.06): list and detail, create (async provisioning job), plan and
 * quota changes, suspend and reactivate, retry of a failed provisioning. Every mutation is audited in
 * `platform_audit_event`, inside the transaction of the change.
 */
@Injectable()
export class PlatformTenantsService {
  readonly #log = new Logger('PlatformTenants');

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly provisioning: ProvisioningService,
    private readonly quotas: QuotaService,
    private readonly audit: PlatformAuditService,
    private readonly directory: TenantDirectory,
    private readonly keycloak: KeycloakAdmin,
    private readonly outbox: OutboxService,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue?: JobQueue,
  ) {}

  private domainOf(slug: string): string {
    return `${slug}.${this.env.BASE_DOMAIN}`.toLowerCase();
  }

  private async load(id: string): Promise<Row> {
    const r = await this.platform.platformTx((trx) => trx.selectFrom('tenant').selectAll().where('id', '=', id).executeTakeFirst());
    if (!r) throw new AppError('NOT_FOUND', 'Tenant not found');
    return r as unknown as Row;
  }

  private async summary(r: Row, storage?: number): Promise<PlatformTenant> {
    const storageUsedBytes = storage ?? (r.status === 'provisioning' || r.status === 'failed' ? 0 : (await this.quotas.snapshot(r.id).catch(() => null))?.storageBytes ?? 0);
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      status: r.status,
      domain: this.domainOf(r.slug),
      plan: r.plan,
      storageUsedBytes,
      createdAt: r.created_at.toISOString(),
    };
  }

  async list(): Promise<PlatformTenant[]> {
    const rows = (await this.platform.platformTx((trx) => trx.selectFrom('tenant').selectAll().orderBy('slug').execute())) as unknown as Row[];
    const out: PlatformTenant[] = [];
    for (let i = 0; i < rows.length; i += 8) out.push(...(await Promise.all(rows.slice(i, i + 8).map((r) => this.summary(r)))));
    return out;
  }

  async detail(id: string): Promise<PlatformTenantDetail> {
    const r = await this.load(id);
    const live = r.status !== 'provisioning' && r.status !== 'failed';
    const [base, overrides, quota] = await Promise.all([this.summary(r), this.quotas.overridesOf(id), this.quotas.effective(id)]);
    const usage = live ? await this.quotas.tenantUsage(id) : await this.emptyUsage(r.plan, quota);
    const settings = (r.settings ?? {}) as { adminEmail?: string | null };
    return {
      ...base,
      adminEmail: settings.adminEmail ?? null,
      provisioning: { attempts: r.provision_attempts, error: r.provision_error, steps: ['rows', ...Object.keys((r.provision_steps ?? {}) as object).filter((s) => s !== 'rows')] }, // the rows exist: step 1 is done
      suspendedAt: r.suspended_at?.toISOString() ?? null,
      suspendedReason: r.suspended_reason,
      quota,
      overrides,
      usage,
    };
  }

  private async emptyUsage(plan: string, quota: PlatformTenantDetail['quota']): Promise<PlatformTenantDetail['usage']> {
    const p = await this.quotas.plan(plan);
    return {
      plan,
      planName: p.name,
      usage: { storageBytes: 0, documents: 0, users: 0, ocrPagesThisMonth: 0 },
      quota,
      meters: [],
      warnAt: 0.8,
    };
  }

  /** `POST /platform/v1/tenants`: rows now, the rest in the `platform.provision` job. */
  async create(input: CreateTenant): Promise<PlatformTenant> {
    await this.quotas.plan(input.plan); // 400 on an unknown plan
    const { tenantId, slug } = await this.provisioning.createPending({
      slug: input.slug,
      name: input.name,
      plan: input.plan,
      adminEmail: input.adminEmail,
      inviteAdmin: true,
    });
    await this.audit.record(undefined, {
      action: 'tenant.created',
      tenantId,
      targetType: 'tenant',
      targetId: tenantId,
      details: { slug, name: input.name, plan: input.plan, adminEmail: input.adminEmail },
    });
    await this.dispatch(tenantId);
    return this.summary(await this.load(tenantId), 0);
  }

  /** Queue the provisioning job (inline in the background when this process has no queue, e.g. the CLI). */
  async dispatch(tenantId: string): Promise<void> {
    if (!this.queue) {
      void this.provisioning.runJob(tenantId, { retryCount: PROVISION_RETRY_LIMIT, retryLimit: PROVISION_RETRY_LIMIT }).catch((e: Error) => this.#log.error(`provisioning ${tenantId} failed: ${e.message}`));
      return;
    }
    await this.queue.createQueue(PLATFORM_PROVISION);
    await this.queue.send(PLATFORM_PROVISION, { tenantId });
  }

  async retryProvisioning(id: string): Promise<PlatformTenant> {
    const r = await this.load(id);
    if (r.status !== 'failed') throw new AppError('INVALID_TRANSITION', `Only a failed provisioning can be retried (status: ${r.status})`);
    await this.platform.platformTx(async (trx) => {
      await trx.updateTable('tenant').set({ status: 'provisioning', provision_error: null }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'tenant.provisioning_retried', tenantId: id, targetType: 'tenant', targetId: id });
    });
    this.directory.invalidate();
    await this.dispatch(id);
    return this.summary(await this.load(id), 0);
  }

  async update(id: string, patch: UpdatePlatformTenant): Promise<PlatformTenantDetail> {
    const r = await this.load(id);
    if (r.status === 'deleting' || r.status === 'deleted') throw new AppError('INVALID_TRANSITION', `Tenant is ${r.status}`);
    const plan = await this.quotas.plan(patch.plan ?? r.plan);
    // `quotaOverrides` replaces the override set (the console sends the whole form; an absent key follows the plan).
    // `null` in an override of a nullable metric means unlimited.
    const overrides = patch.quotaOverrides ?? (await this.quotas.overridesOf(id));
    await this.platform.platformTx(async (trx) => {
      await trx
        .updateTable('tenant')
        .set({ plan: plan.id, ...(patch.name ? { name: patch.name } : {}) })
        .where('id', '=', id)
        .execute();
      await this.quotas.apply(trx, id, plan, overrides);
      await this.audit.record(trx, {
        action: 'tenant.updated',
        tenantId: id,
        targetType: 'tenant',
        targetId: id,
        details: { from: { plan: r.plan, name: r.name }, to: { plan: plan.id, name: patch.name ?? r.name }, quotaOverrides: patch.quotaOverrides ?? null },
      });
    });
    if (patch.name && patch.name !== r.name) await this.keycloak.updateRealm(`t-${r.slug}`, { displayName: patch.name, displayNameHtml: patch.name }).catch((e: Error) => this.#log.warn(`realm rename failed: ${e.message}`));
    this.directory.invalidate();
    return this.detail(id);
  }

  async suspend(id: string, reason: string): Promise<PlatformTenant> {
    const r = await this.load(id);
    if (r.status === 'suspended') return this.summary(r);
    if (r.status !== 'active') throw new AppError('INVALID_TRANSITION', `Only an active tenant can be suspended (status: ${r.status})`);
    await this.platform.platformTx(async (trx) => {
      await trx.updateTable('tenant').set({ status: 'suspended', suspended_at: sql<Date>`now()`, suspended_reason: reason }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'tenant.suspended', tenantId: id, targetType: 'tenant', targetId: id, details: { reason } });
    });
    this.directory.invalidate();
    // Revoke sessions: BFF sessions of the tenant (data untouched otherwise) and every Keycloak SSO session of its realm.
    await this.database.db.tx({ tenantId: id }, async (trx) => {
      const n = await trx.deleteFrom('web_session').executeTakeFirst();
      this.#log.log(`tenant ${r.slug} suspended: ${n.numDeletedRows} sessions revoked`);
      await this.outbox.emit(trx, TenantSuspended, { aggregateId: id, actor: { type: 'system', id: null }, payload: { tenantId: id, slug: r.slug, reason } });
    });
    await this.keycloak.logoutAllSessions(`t-${r.slug}`).catch((e: Error) => this.#log.warn(`Keycloak logout-all failed for t-${r.slug}: ${e.message}`));
    return this.summary(await this.load(id));
  }

  async reactivate(id: string): Promise<PlatformTenant> {
    const r = await this.load(id);
    if (r.status === 'active') return this.summary(r);
    if (r.status !== 'suspended') throw new AppError('INVALID_TRANSITION', `Only a suspended tenant can be reactivated (status: ${r.status})`);
    await this.platform.platformTx(async (trx) => {
      await trx.updateTable('tenant').set({ status: 'active', suspended_at: null, suspended_reason: null }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'tenant.reactivated', tenantId: id, targetType: 'tenant', targetId: id });
    });
    this.directory.invalidate();
    await this.database.db.tx({ tenantId: id }, (trx) =>
      this.outbox.emit(trx, TenantReactivated, { aggregateId: id, actor: { type: 'system', id: null }, payload: { tenantId: id, slug: r.slug } }),
    );
    return this.summary(await this.load(id));
  }

  async usageHistory(id: string, days: number): Promise<UsageDay[]> {
    await this.load(id);
    const rows = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant_usage_daily').selectAll().where('tenant_id', '=', id).orderBy('day', 'desc').limit(days).execute(),
    );
    return rows
      .map((r) => ({
        day: typeof r.day === 'string' ? r.day : (r.day as Date).toISOString().slice(0, 10),
        storageBytes: Number(r.storage_bytes),
        documents: Number(r.documents),
        usersTotal: r.users_total,
        activeUsers: r.active_users,
        ocrPages: r.ocr_pages,
        ingestJobs: r.ingest_jobs,
        apiCalls: Number(r.api_calls),
      }))
      .reverse();
  }
}

