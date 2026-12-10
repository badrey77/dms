import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module.js';

/**
 * NestJS standalone worker (PIPE §1.1): no HTTP API, only `/healthz` + `/metrics` on
 * WORKER_HTTP_PORT (default 3001). Job handlers are registered through `JobRegistry`.
 */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule.forRoot());
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  Logger.log('worker started', 'Bootstrap');
}

bootstrap().catch((err: unknown) => {
  Logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err), 'Bootstrap');
  process.exit(1);
});
