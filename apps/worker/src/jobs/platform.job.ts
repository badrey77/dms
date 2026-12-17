import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { MeteringService, PLATFORM_METER_USAGE, PLATFORM_PROVISION, PROVISION_RETRY_LIMIT, ProvisioningService } from '@dms/core';
import { JobRegistry } from '../job-registry.js';

/**
 * Platform jobs (Phase 7): tenant provisioning (T7.02, `platform.provision`, retried with backoff; the last failure
 * marks the tenant `failed`) and the daily usage metering with its billing webhook (T7.05, 00:10 UTC).
 */
@Injectable()
export class PlatformJobs implements OnModuleInit {
  readonly #log = new Logger('PlatformJobs');

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(ProvisioningService) private readonly provisioning: ProvisioningService,
    @Inject(MeteringService) private readonly metering: MeteringService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.platform(PLATFORM_PROVISION, async (job) => {
      this.#log.log(`provisioning tenant ${job.payload.tenantId} (attempt ${job.retryCount + 1})`);
      await this.provisioning.runJob(job.payload.tenantId, { retryCount: job.retryCount, retryLimit: PROVISION_RETRY_LIMIT });
    });
    await this.registry.platformCron(PLATFORM_METER_USAGE, '10 0 * * *', {}, async (job) => {
      const r = await this.metering.meterAll(job.payload.day);
      this.#log.log(`metering ${r.day}: ${r.reported}/${r.tenants} tenants reported, ${r.failed} failed`);
    });
  }
}
