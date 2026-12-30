import { Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import type { Env } from '@dms/config';
import { CoreModule, PipeModule, type PipeModuleOptions } from '@dms/core';
import { Metrics, createLogger, type Logger } from '@dms/observability';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { ContentController } from './content/content.controller.js';
import { RedactionController } from './content/redaction.controller.js';
import { BatchesController } from './content/batches.controller.js';
import { IngestController } from './content/ingest.controller.js';
import { PipelineAdminController } from './admin/pipeline-admin.controller.js';
import { CaptureSourcesController, MaintenanceController } from './admin/capture-admin.controller.js';
import { UploadsController } from './content/uploads.controller.js';
import { DocumentsController } from './documents/documents.controller.js';
import { TrashController } from './documents/trash.controller.js';
import { FoldersController } from './folders/folders.controller.js';
import { TlsAskController } from './internal/tls-ask.controller.js';
import { HealthController } from './health/health.controller.js';
import { healthIndicatorsProvider } from './health/indicators.js';
import { ROOT_LOGGER, RequestLoggingMiddleware } from './http/logging.js';
import { AuditInterceptor } from './http/audited.js';
import { HttpMetricsInterceptor, METRICS, MetricsController } from './http/metrics.js';
import { ProblemFilter } from './http/problem.filter.js';
import { MeController } from './me/me.controller.js';
import { DocumentMetadataController } from './metadata/document-metadata.controller.js';
import { TagsController } from './metadata/tags.controller.js';
import { SavedSearchesController } from './search/saved-searches.controller.js';
import { SearchController } from './search/search.controller.js';
import { Phase5AdminController } from './admin/phase5-admin.controller.js';
import { AnnotationsController } from './annotations/annotations.controller.js';
import { OperationsController } from './annotations/operations.controller.js';
import { StampsController } from './annotations/stamps.controller.js';
import { TemplatesController } from './metadata/templates.controller.js';
import { AclController } from './acl/acl.controller.js';
import { IdentityAdminController } from './admin/identity-admin.controller.js';
import { ClassificationAdminController } from './admin/classification-admin.controller.js';
import { ReviewController } from './review/review.controller.js';
import { WorkflowDefsController } from './workflow/workflow-defs.controller.js';
import { RetentionController } from './records/retention.controller.js';
import { LegalHoldsController } from './records/legal-holds.controller.js';
import { DispositionsController, DocumentDispositionController, RetentionDueController } from './records/disposition.controller.js';
import { DocumentRecordsController } from './records/document-records.controller.js';
import { WorkflowsController } from './workflow/workflows.controller.js';
import { TasksController } from './workflow/tasks.controller.js';
import { NotificationsController } from './notifications/notifications.controller.js';
import { DevClockController } from './dev/dev-clock.controller.js';
import { DevGcController } from './dev/dev-gc.controller.js';
import { AuditController } from './audit/audit.controller.js';
import { TenantAdminController } from './admin/tenant-admin.controller.js';
import { PlatformController } from './platform/platform.controller.js';
import { RateLimitMiddleware } from './tenancy/rate-limit.middleware.js';
import { TenantResolutionMiddleware } from './tenancy/tenant-resolution.middleware.js';

export interface AppModuleOptions {
  env: Env;
  logger?: Logger;
  metrics?: Metrics;
  /** Extra modules (e.g. a test double for INGEST_SUBMISSION_PORT, provided from a @Global module). */
  imports?: (Type | DynamicModule)[];
  /** PIPE overrides (tests: memory queue/blob store, fake sidecar and scanner, CORE adapters). */
  pipe?: Omit<PipeModuleOptions, 'env'>;
}

/**
 * Every controller of the API. The @Audited reflection test walks this list: register new controllers here.
 */
export const API_CONTROLLERS = [
  HealthController,
  TlsAskController,
  AuthController,
  MeController,
  FoldersController,
  AclController,
  IdentityAdminController,
  ClassificationAdminController,
  ReviewController,
  TenantAdminController,
  PlatformController,
  AuditController,
  DocumentsController,
  TrashController,
  DocumentMetadataController,
  TemplatesController,
  TagsController,
  SearchController,
  SavedSearchesController,
  Phase5AdminController,
  AnnotationsController,
  StampsController,
  WorkflowDefsController,
  RetentionController,
  LegalHoldsController,
  RetentionDueController,
  DispositionsController,
  DocumentDispositionController,
  DocumentRecordsController,
  WorkflowsController,
  TasksController,
  NotificationsController,
  OperationsController,
  ContentController,
  RedactionController,
  UploadsController,
  BatchesController,
  IngestController,
  PipelineAdminController,
  CaptureSourcesController,
  MaintenanceController,
  MetricsController,
];

@Module({})
export class AppModule implements NestModule {
  static forRoot(opts: AppModuleOptions): DynamicModule {
    const logger = opts.logger ?? createLogger({ service: opts.env.SERVICE_NAME, level: opts.env.LOG_LEVEL });
    const metrics = opts.metrics ?? new Metrics({ service: opts.env.SERVICE_NAME, defaultMetrics: opts.env.METRICS_ENABLED });
    return {
      module: AppModule,
      imports: [CoreModule.forRoot({ env: opts.env, mode: 'http' }), PipeModule.forRoot({ env: opts.env, ...opts.pipe }), ...(opts.imports ?? [])],
      // The dev clock exists only with DEV_CLOCK=1 (absent from the routes and the OpenAPI document otherwise).
      controllers: opts.env.DEV_CLOCK ? [...API_CONTROLLERS, DevClockController, DevGcController] : API_CONTROLLERS,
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
    consumer.apply(RequestLoggingMiddleware, TenantResolutionMiddleware, RateLimitMiddleware).forRoutes('*');
  }
}
