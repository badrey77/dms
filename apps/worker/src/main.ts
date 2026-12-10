import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@dms/config';
import { CoreModule, DatabaseService, TenantDirectory } from '@dms/core';
import { WorkerModule } from './worker.module.js';

/**
 * NestJS standalone worker (PIPE §1.1): no HTTP API, only `/healthz` + `/metrics` on
 * WORKER_HTTP_PORT (default 3001). Job handlers are registered through `JobRegistry`.
 *
 * Wiring (T0.90): jobs run in `Db.tx` of the job's tenant on the `DATABASE_URL` pool (role
 * dms_worker, RLS applies); the platform cron fan-out lists active tenants through core/tenancy.
 */
async function bootstrap(): Promise<void> {
  const env = loadConfig({ SERVICE_NAME: 'dms-worker', ...process.env });
  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot({
      imports: [CoreModule.forRoot({ env, mode: 'standalone' })],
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
