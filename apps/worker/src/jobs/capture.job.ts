import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@dms/config';
import { BLOB_GC, BLOB_SCRUB, BlobMaintenanceService, CAPTURE_POLL, CapturePoller, ENV } from '@dms/core';
import { fanOutToTenants, type ActiveTenantProvider, type JobQueue } from '@dms/queue';
import { JobRegistry } from '../job-registry.js';
import { ACTIVE_TENANT_PROVIDER, JOB_QUEUE } from '../tokens.js';

/**
 * Capture sources (T10.21-T10.23) and blob maintenance (T10.25).
 *
 * `capture.poll` runs per tenant. pg-boss crons are per minute, so an in-process ticker (`CAPTURE_TICK_MS`, 10 s) fans the
 * job out to the active tenants; each run only polls the sources that are due (`poll_seconds`), so an idle tenant costs one
 * indexed query per tick. Overlap is harmless: ingestion claims every item in `capture_seen` before it creates jobs.
 * `maintenance.gc` (daily) and `maintenance.scrub` (weekly) run per tenant.
 */
@Injectable()
export class CaptureJobs implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly #log = new Logger('CaptureJobs');
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(CapturePoller) private readonly poller: CapturePoller,
    @Inject(BlobMaintenanceService) private readonly maintenance: BlobMaintenanceService,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(ACTIVE_TENANT_PROVIDER) private readonly tenants: ActiveTenantProvider,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenantManaged(CAPTURE_POLL, async (job) => {
      const reports = await this.poller.pollTenant(job.tenantId, { sourceId: job.payload.sourceId });
      for (const r of reports) {
        if (r.tally.ingested || r.status === 'error') this.#log.log(`${job.tenantId}: source ${r.name}: ${r.status}, ingested ${r.tally.ingested}${r.error ? `, ${r.error}` : ''}`);
      }
    });
    await this.registry.tenantManaged(BLOB_GC, async (job) => {
      const run = await this.maintenance.runGc(job.tenantId);
      this.#log.log(`${job.tenantId}: blob gc ${run.status} ${JSON.stringify(run.stats)}`);
    });
    await this.registry.tenantManaged(BLOB_SCRUB, async (job) => {
      const run = await this.maintenance.runScrub(job.tenantId);
      this.#log.log(`${job.tenantId}: blob scrub ${run.status} ${JSON.stringify(run.stats)}`);
    });
    await this.registry.tenantCron({ name: 'blob-gc', cron: '15 3 * * *', target: BLOB_GC, payloadFor: () => ({}) });
    await this.registry.tenantCron({ name: 'blob-scrub', cron: '45 3 * * 0', target: BLOB_SCRUB, payloadFor: () => ({}) });
  }

  onApplicationBootstrap(): void {
    void this.registry.ready.then(() => {
      if (!this.registry.registered.includes(CAPTURE_POLL.name)) return;
      this.#timer = setInterval(() => void this.tick(), this.env.CAPTURE_TICK_MS);
      this.#timer.unref();
    });
  }

  onApplicationShutdown(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  private async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      await fanOutToTenants(this.queue, this.tenants, { target: CAPTURE_POLL, payloadFor: () => ({}), singletonKey: CAPTURE_POLL.name });
    } catch (e) {
      this.#log.warn(`capture.poll tick failed: ${(e as Error).message}`);
    } finally {
      this.#ticking = false;
    }
  }
}
