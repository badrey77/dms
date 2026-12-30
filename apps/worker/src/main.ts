import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@dms/config';
import { CoreModule, DatabaseService, PipeModule, TenantDirectory } from '@dms/core';
import { loadWorkerConfig } from './config.js';
import { AuditJobs } from './jobs/audit.job.js';
import { CaptureJobs } from './jobs/capture.job.js';
import { OperationJobs } from './jobs/operations.job.js';
import { RedactionJobs } from './jobs/redaction.job.js';
import { TextReextractJobs } from './jobs/text-reextract.job.js';
import { OutboxJobs } from './jobs/outbox.job.js';
import { WorkflowJobs } from './jobs/workflow.job.js';
import { RecordsJobs } from './jobs/records.job.js';
import { PlatformJobs } from './jobs/platform.job.js';
import { PipelineJobs } from './jobs/pipeline.job.js';
import { WorkerMetrics } from './ops/metrics.js';
import { WorkerModule, createWorkerQueue } from './worker.module.js';

/**
 * NestJS standalone worker (PIPE §1.1): no HTTP API, only `/healthz` + `/metrics` on
 * WORKER_HTTP_PORT (default 3001). Job handlers are registered through `JobRegistry`.
 *
 * Wiring (T0.90): jobs run in `Db.tx` of the job's tenant on the `DATABASE_URL` pool (role
 * dms_worker, RLS applies); the platform cron fan-out lists active tenants through core/tenancy.
 */
async function bootstrap(): Promise<void> {
  const env = loadConfig({ SERVICE_NAME: 'dms-worker', ...process.env });
  const config = loadWorkerConfig();
  const metrics = new WorkerMetrics();
  // One pg-boss instance: the worker consumes, the pipeline also sends (next stage, in the stage's tx).
  const queue = createWorkerQueue(config, metrics);
  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot({
      config,
      metrics,
      queue,
      imports: [CoreModule.forRoot({ env, mode: 'standalone' }), PipeModule.forRoot({ env, queue })],
      providers: [PipelineJobs, CaptureJobs, AuditJobs, OutboxJobs, WorkflowJobs, RecordsJobs, OperationJobs, RedactionJobs, TextReextractJobs, PlatformJobs],
      runnerProvider: { useFactory: (database: DatabaseService) => database.db, inject: [DatabaseService] },
      tenantsProvider: { useExisting: TenantDirectory },
    }),
  );
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  Logger.log('worker started', 'Bootstrap');
}

bootstrap().catch((err: unknown) => {
  Logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err), 'Bootstrap');
  process.exit(1);
});
