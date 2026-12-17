import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { StageName } from '@dms/contracts';
import {
  INGEST_DLQ,
  PipelineOrchestrator,
  STAGE_QUEUES,
  UPLOAD_EXPIRE,
  UploadExpiry,
} from '@dms/core';
import type { Tx } from '@dms/db';
import { JobRegistry } from '../job-registry.js';

/**
 * Every pipeline stage has a consumer queue (D-04). Stages without a handler (`classify`, `extract`, `validate`
 * until Phase 9) pass through as `skipped`, so the `full` profile completes.
 */
export const PIPELINE_STAGES: readonly StageName[] = StageName.options;

/** `ingest.normalize`, `ingest.cleanup` and `ingest.ocr`: the queues with a per-tenant fair share (D-34). */
export const HEAVY_STAGES: ReadonlySet<StageName> = new Set<StageName>(['normalize', 'cleanup', 'ocr']);

/**
 * Ingest pipeline consumers (T1.23): one worker per stage queue, the dead-letter queue, and the per-tenant
 * upload expiry cron (T1.21). Stage handlers open their own short transactions (no wrapping tx).
 */
@Injectable()
export class PipelineJobs implements OnModuleInit {
  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(PipelineOrchestrator) private readonly orchestrator: PipelineOrchestrator,
    @Inject(UploadExpiry) private readonly expiry: UploadExpiry,
  ) {}

  async onModuleInit(): Promise<void> {
    // The dead-letter queue first, so it is created with its own policy.
    await this.registry.tenantManaged(INGEST_DLQ, (job) =>
      this.orchestrator.deadLetter(job.tenantId, job.payload),
    );
    for (const stage of PIPELINE_STAGES) {
      const def = STAGE_QUEUES[stage];
      await this.registry.tenantManaged(
        def,
        async (job) => {
          await this.orchestrator.handle({
            tenantId: job.tenantId,
            payload: job.payload,
            retryCount: job.retryCount,
            retryLimit: def.options.retryLimit ?? 0,
            traceparent: job.traceparent,
            signal: job.signal,
          });
        },
        {
          localConcurrency: ['normalize', 'scan', 'cleanup', 'ocr'].includes(stage) ? 2 : 4,
          // Hard ceiling across replicas (pg-boss groups); the tenant's own cap (ingest_concurrency) applies below it.
          perTenantConcurrency: 8,
          fairShare: HEAVY_STAGES.has(stage),
        },
      );
    }
    await this.registry.tenant(UPLOAD_EXPIRE, async (job, trx) => {
      await this.expiry.expire(trx as Tx, (job.payload as { batch: number }).batch);
    });
    await this.registry.tenantCron({
      name: 'upload-expire',
      cron: '*/15 * * * *',
      target: UPLOAD_EXPIRE,
      payloadFor: () => ({ batch: 200 }),
    });
  }
}
