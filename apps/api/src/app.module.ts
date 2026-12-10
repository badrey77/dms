import { Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import type { Env } from '@dms/config';
import { CoreModule } from '@dms/core';
import { Metrics, createLogger, type Logger } from '@dms/observability';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { DocumentsController } from './documents/documents.controller.js';
import { FoldersController } from './folders/folders.controller.js';
import { HealthController } from './health/health.controller.js';
import { healthIndicatorsProvider } from './health/indicators.js';
import { ROOT_LOGGER, RequestLoggingMiddleware } from './http/logging.js';
import { AuditInterceptor } from './http/audited.js';
import { HttpMetricsInterceptor, METRICS, MetricsController } from './http/metrics.js';
import { ProblemFilter } from './http/problem.filter.js';
import { MeController } from './me/me.controller.js';
import { TenantResolutionMiddleware } from './tenancy/tenant-resolution.middleware.js';

export interface AppModuleOptions {
  env: Env;
  logger?: Logger;
  metrics?: Metrics;
  /** Extra modules (e.g. a test double for INGEST_SUBMISSION_PORT, provided from a @Global module). */
  imports?: (Type | DynamicModule)[];
}

/**
 * Every controller of the API. The @Audited reflection test walks this list: register new controllers here
 * (PIPE: uploads, ingest, content).
 */
export const API_CONTROLLERS = [HealthController, AuthController, MeController, FoldersController, DocumentsController, MetricsController];

@Module({})
export class AppModule implements NestModule {
  static forRoot(opts: AppModuleOptions): DynamicModule {
    const logger = opts.logger ?? createLogger({ service: opts.env.SERVICE_NAME, level: opts.env.LOG_LEVEL });
    const metrics = opts.metrics ?? new Metrics({ service: opts.env.SERVICE_NAME, defaultMetrics: opts.env.METRICS_ENABLED });
    return {
      module: AppModule,
      imports: [CoreModule.forRoot({ env: opts.env, mode: 'http' }), ...(opts.imports ?? [])],
      controllers: API_CONTROLLERS,
      providers: [
        { provide: ROOT_LOGGER, useValue: logger },
        { provide: METRICS, useValue: metrics },
        AuthService,
        healthIndicatorsProvider,
        { provide: APP_FILTER, useClass: ProblemFilter },
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
        { provide: APP_INTERCEPTOR, useClass: HttpMetricsInterceptor },
        { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // CLS (request id) is mounted first by ClsModule; then access logs, then tenant resolution (T0.13).
    consumer.apply(RequestLoggingMiddleware, TenantResolutionMiddleware).forRoutes('*');
  }
}
