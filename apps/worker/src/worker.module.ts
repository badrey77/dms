import { Module, type DynamicModule, type ModuleMetadata, type Provider } from '@nestjs/common';
import { PgBossJobQueue, type ActiveTenantProvider, type JobQueue, type TenantTxRunner } from '@dms/queue';
import { loadWorkerConfig, type WorkerConfig } from './config.js';
import { HeartbeatJob } from './jobs/heartbeat.job.js';
import { JobRegistry } from './job-registry.js';
import { WorkerMetrics } from './ops/metrics.js';
import { OpsHttpService } from './ops/ops-http.service.js';
import { ACTIVE_TENANT_PROVIDER, JOB_QUEUE, TENANT_TX_RUNNER, WORKER_CONFIG } from './tokens.js';

/** Placeholder until the integrator binds `@dms/db`'s `Db` (it implements `TenantTxRunner`). */
export class UnwiredTenantTxRunner implements TenantTxRunner {
  tx<T>(): Promise<T> {
    return Promise.reject(new Error('TenantTxRunner is not wired: bind TENANT_TX_RUNNER to @dms/db Db'));
  }
}

/** Placeholder until the integrator binds core/tenancy's active-tenant query. */
export class UnwiredActiveTenantProvider implements ActiveTenantProvider {
  listActiveTenantIds(): Promise<string[]> {
    return Promise.reject(new Error('ActiveTenantProvider is not wired: bind ACTIVE_TENANT_PROVIDER to core/tenancy'));
  }
}

export interface WorkerModuleOptions {
  config?: WorkerConfig;
  /** Override the queue (tests: `MemoryJobQueue`). Default: pg-boss on `config.databaseUrl`. */
  queue?: JobQueue;
  runner?: TenantTxRunner;
  tenants?: ActiveTenantProvider;
  /** Modules to import (the app imports `CoreModule` to bind the runner and tenant provider). */
  imports?: ModuleMetadata['imports'];
  /** Provider for TENANT_TX_RUNNER (e.g. a factory on @dms/core's DatabaseService); wins over `runner`. */
  runnerProvider?: Omit<Provider & object, 'provide'>;
  /** Provider for ACTIVE_TENANT_PROVIDER (e.g. `useExisting: TenantDirectory`); wins over `tenants`. */
  tenantsProvider?: Omit<Provider & object, 'provide'>;
  metrics?: WorkerMetrics;
  /** Extra providers (feature job modules). */
  providers?: Provider[];
}

/**
 * The worker's pg-boss queue. Exposed so `main.ts` can hand the same instance to feature modules that also
 * send jobs (PipeModule), instead of opening a second pool.
 */
export function createWorkerQueue(config: WorkerConfig, metrics: WorkerMetrics): JobQueue {
  if (!config.databaseUrl) throw new Error('DATABASE_URL (or WORKER_DATABASE_URL) is required');
  return PgBossJobQueue.fromConnection(
    {
      connectionString: config.databaseUrl,
      schema: config.pgBossSchema,
      applicationName: 'dms-worker',
      // The schema is created by infra/postgres/init/03-pgboss.sql; dms_worker cannot CREATE SCHEMA.
      createSchema: false,
    },
    { observer: metrics },
  );
}

@Module({})
export class WorkerModule {
  static forRoot(options: WorkerModuleOptions = {}): DynamicModule {
    const config = options.config ?? loadWorkerConfig();
    const metrics = options.metrics ?? new WorkerMetrics();
    const queueProvider: Provider = options.queue
      ? { provide: JOB_QUEUE, useValue: options.queue }
      : { provide: JOB_QUEUE, useFactory: (): JobQueue => createWorkerQueue(config, metrics) };
    return {
      module: WorkerModule,
      imports: options.imports ?? [],
      providers: [
        { provide: WORKER_CONFIG, useValue: config },
        { provide: WorkerMetrics, useValue: metrics },
        queueProvider,
        options.runnerProvider
          ? ({ ...options.runnerProvider, provide: TENANT_TX_RUNNER } as Provider)
          : { provide: TENANT_TX_RUNNER, useValue: options.runner ?? new UnwiredTenantTxRunner() },
        options.tenantsProvider
          ? ({ ...options.tenantsProvider, provide: ACTIVE_TENANT_PROVIDER } as Provider)
          : { provide: ACTIVE_TENANT_PROVIDER, useValue: options.tenants ?? new UnwiredActiveTenantProvider() },
        JobRegistry,
        OpsHttpService,
        HeartbeatJob,
        ...(options.providers ?? []),
      ],
      exports: [JobRegistry, JOB_QUEUE, TENANT_TX_RUNNER, ACTIVE_TENANT_PROVIDER],
    };
  }
}
