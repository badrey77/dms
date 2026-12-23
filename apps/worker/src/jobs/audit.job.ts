import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@dms/config';
import { AUDIT_EXPORT, AuditLogService, AuditSealService, AuditService, BLOB_STORE, ENV } from '@dms/core';
import type { Tx } from '@dms/db';
import { defineQueue, fanOutToTenants, type ActiveTenantProvider, type JobQueue } from '@dms/queue';
import { tenantKeys, type BlobStore } from '@dms/storage';
import { JobRegistry } from '../job-registry.js';
import { ACTIVE_TENANT_PROVIDER, JOB_QUEUE } from '../tokens.js';

export const AUDIT_SEAL = defineQueue<{ limit: number }>('audit.seal', { retryLimit: 2, expireInSeconds: 120 });
export const AUDIT_ANCHOR = defineQueue<{ date?: string }>('audit.anchor', { retryLimit: 5, expireInSeconds: 300 });
/** D-11: new audit rows are sealed within seconds. pg-boss cron is per minute, so an in-process ticker adds the rest. */
export const AUDIT_SEAL_TICK_MS = 5_000;

/**
 * Audit sealer (T2.07): `audit.seal` per tenant appends the tenant's unsealed audit rows to its hash chain
 * (cron every minute + a 5 s ticker; one job per tenant at a time through the singleton key, and an advisory lock
 * in the transaction). `audit.anchor` nightly writes the chain head to `dms-audit-archive`
 * (`tenants/<id>/audit-anchors/<date>.json`).
 */
@Injectable()
export class AuditJobs implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly #log = new Logger('AuditJobs');
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(AuditSealService) private readonly seals: AuditSealService,
    @Inject(AuditLogService) private readonly log: AuditLogService,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(ACTIVE_TENANT_PROVIDER) private readonly tenants: ActiveTenantProvider,
    @Inject(ENV) private readonly env: Env,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(AuditService) private readonly audit?: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenant(AUDIT_SEAL, async (job, trx) => {
      const r = await this.seals.seal(trx as Tx, job.payload.limit);
      if (r.sealed) this.#log.debug(`tenant ${job.tenantId}: sealed ${r.sealed}, head ${r.headSeq}`);
    });
    await this.registry.tenantCron({ name: 'audit-seal', cron: '* * * * *', target: AUDIT_SEAL, payloadFor: () => ({ limit: 5000 }) });
    await this.registry.tenant(AUDIT_ANCHOR, async (job, trx) => {
      await this.anchor(trx as Tx, job.tenantId, job.payload.date ?? new Date().toISOString().slice(0, 10));
      await this.log.pruneExports(job.tenantId);
    });
    // T15.03: CSV exports requested through GET /audit/export; finished ones are pruned after their 24 h expiry (with the daily anchor).
    await this.registry.tenantManaged(AUDIT_EXPORT, (job) => this.log.runExport(job.tenantId, job.payload.exportId));
    await this.registry.tenantCron({ name: 'audit-anchor', cron: '30 2 * * *', target: AUDIT_ANCHOR, payloadFor: () => ({}) });
  }

  onApplicationBootstrap(): void {
    // After the registry has registered the handlers (its hook may run after this one).
    void this.registry.ready.then(() => {
      if (!this.registry.registered.includes(AUDIT_SEAL.name)) return;
      this.#timer = setInterval(() => void this.tick(), AUDIT_SEAL_TICK_MS);
      this.#timer.unref();
    });
  }

  onApplicationShutdown(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  /** Seal the chain (in the job's tx), then store `{headSeq, headHash}` as the day's anchor. */
  async anchor(trx: Tx, tenantId: string, date: string): Promise<{ headSeq: number | null; headHash: string | null }> {
    const head = await this.seals.seal(trx);
    const body = JSON.stringify({ tenantId, date, headSeq: head.headSeq, headHash: head.headHash, anchoredAt: new Date().toISOString() });
    await this.store.put({ bucket: this.env.S3_BUCKET_AUDIT_ARCHIVE, key: tenantKeys(tenantId).auditAnchor(`${date}.json`) }, Buffer.from(body), {
      contentType: 'application/json',
    });
    await this.audit?.record(trx, {
      action: 'audit.anchored',
      resourceType: 'audit',
      details: { date, headSeq: head.headSeq, headHash: head.headHash },
      actor: { type: 'system', id: null },
    });
    this.#log.log(`tenant ${tenantId}: audit anchor ${date} at seq ${head.headSeq}`);
    return { headSeq: head.headSeq, headHash: head.headHash };
  }

  private async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      await fanOutToTenants(this.queue, this.tenants, { target: AUDIT_SEAL, payloadFor: () => ({ limit: 5000 }), singletonKey: AUDIT_SEAL.name });
    } catch (e) {
      this.#log.warn(`audit.seal tick failed: ${(e as Error).message}`);
    } finally {
      this.#ticking = false;
    }
  }
}
