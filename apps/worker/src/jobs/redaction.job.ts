import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { REDACTION_RUN, RedactionService } from '@dms/core';
import { JobRegistry } from '../job-registry.js';

/**
 * Redaction burn-in (T11.20): `redaction.run` runs one apply request through the sidecar. Heavy (rasterize + OCR), so it takes the
 * per-tenant fair share like the OCR stage. Retries transient sidecar errors; the service fails the run on the last attempt.
 */
@Injectable()
export class RedactionJobs implements OnModuleInit {
  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(RedactionService) private readonly redactions: RedactionService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenantManaged(
      REDACTION_RUN,
      (job) =>
        this.redactions.run(job.tenantId, job.payload.runId, {
          retryCount: job.retryCount,
          retryLimit: REDACTION_RUN.options.retryLimit ?? 0,
          traceparent: job.traceparent,
          signal: job.signal,
        }),
      { localConcurrency: 1, perTenantConcurrency: 2, fairShare: true },
    );
  }
}
