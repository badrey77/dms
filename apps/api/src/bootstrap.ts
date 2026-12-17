import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { DynamicModule, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { Env } from '@dms/config';
import { createLogger, type Logger } from '@dms/observability';
import { AppModule, type AppModuleOptions } from './app.module.js';
import { PinoNestLogger } from './http/logging.js';
import { apiCachePolicy } from './http/api-cache-policy.js';

export interface CreateAppOptions {
  env: Env;
  logger?: Logger;
  /** Extra Nest modules (test doubles, PIPE feature modules). */
  imports?: (Type | DynamicModule)[];
  pipe?: AppModuleOptions['pipe'];
}

/** Build the configured API (shared by main, tests and the OpenAPI generator). Does not listen. */
export async function createApp(opts: CreateAppOptions): Promise<NestExpressApplication> {
  const logger = opts.logger ?? createLogger({ service: opts.env.SERVICE_NAME, level: opts.env.LOG_LEVEL });
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot({ env: opts.env, logger, ...(opts.imports && { imports: opts.imports }), ...(opts.pipe && { pipe: opts.pipe }) }),
    { logger: new PinoNestLogger(logger), bodyParser: true },
  );
  // nginx in front (T0.90) sets X-Forwarded-Proto/Host; the API trusts one hop.
  app.set('trust proxy', opts.env.TRUST_PROXY ? 1 : false);
  app.disable('x-powered-by');
  app.use(cookieParser());
  app.use(apiCachePolicy);
  app.enableShutdownHooks();
  return app;
}
