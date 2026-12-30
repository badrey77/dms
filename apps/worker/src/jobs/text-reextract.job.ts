import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { TEXT_REEXTRACT, TextReextractService } from '@dms/core';
import { JobRegistry } from '../job-registry.js';

/** `text.reextract`: heavy (OCR), so it takes the per-tenant fair share like the OCR stage. */
@Injectable()
export class TextReextractJobs implements OnModuleInit {
  readonly #log = new Logger('TextReextractJobs');

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(TextReextractService) private readonly reextract: TextReextractService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenantManaged(
      TEXT_REEXTRACT,
      async (job) => {
        const s = await this.reextract.run(job.tenantId, job.id, job.payload, {
          ...(job.traceparent && { traceparent: job.traceparent }),
          signal: job.signal,
        });
        this.#log.log(`tenant ${job.tenantId}: text re-extraction: ${JSON.stringify(s)}`);
      },
      { localConcurrency: 2, perTenantConcurrency: 2, fairShare: true },
    );
  }
}
