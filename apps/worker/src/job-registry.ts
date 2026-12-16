import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import {
  PermanentJobError,
  defineQueue,
  registerPlatformWorker,
  registerTenantCron,
  registerTenantWorker,
  type ActiveTenantProvider,
  type JobHandler,
  type JobQueue,
  type QueueDefinition,
  type ReceivedJob,
  type TenantCronOptions,
  type TenantJobHandler,
  type TenantTxRunner,
  type WorkOptions,
} from '@dms/queue';
import { FairShare } from './fair-share.js';
import type { WorkerConfig } from './config.js';
import { ACTIVE_TENANT_PROVIDER, JOB_QUEUE, TENANT_TX_RUNNER, WORKER_CONFIG } from './tokens.js';

/**
 * Where feature modules declare their job handlers (in `onModuleInit`). On bootstrap the registry
 * starts the queue, creates every queue (dead-letter queues first) and starts the workers.
 * Tenant handlers always run inside `runner.tx({tenantId, userId})` (D-34). `WORKER_QUEUES`
 * limits which queues this replica consumes.
 */
/** How long a suspended tenant's jobs wait before being looked at again. */
export const DEFER_SECONDS = 60;
/** How long a job over its tenant's fair share waits before being looked at again. */
export const FAIR_DEFER_SECONDS = 3;
/** In-flight cap of a tenant without a quota row (and of tenants whose quota is not readable). */
export const DEFAULT_TENANT_CONCURRENCY = 4;

@Injectable()
export class JobRegistry implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobRegistry.name);
  private readonly pending: (() => Promise<void>)[] = [];
  private readonly created = new Set<string>();
  private started = false;
  /** In-flight heavy jobs per tenant, shared by the heavy queues of this process (T7.21). */
  readonly fairShare = new FairShare();
  readonly registered: string[] = [];
  #ready!: () => void;
  /**
   * Resolves once the queue is started and every handler is registered (`registered` is final). Providers that
   * depend on it start from `ready.then(…)` in their own bootstrap hook: Nest does not order hooks across providers.
   */
  readonly ready: Promise<void> = new Promise((resolve) => (this.#ready = resolve));

  constructor(
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(TENANT_TX_RUNNER) private readonly runner: TenantTxRunner,
    @Inject(ACTIVE_TENANT_PROVIDER) private readonly tenants: ActiveTenantProvider,
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
  ) {}

  tenant<P extends object>(def: QueueDefinition<P>, handler: TenantJobHandler<P>, options?: WorkOptions): Promise<void> {
    return this.add(def.name, async () => {
      await this.ensureQueue(def);
      await registerTenantWorker(
        this.queue,
        this.runner,
        def,
        async (job, trx) => {
          if (await this.deferred(def, job)) return;
          await handler(job, trx);
        },
        options,
      );
    });
  }

  /**
   * Tenant queue whose handler manages its own transactions (no wrapping `runner.tx`): for long jobs that
   * must not hold a transaction during I/O, e.g. the ingest pipeline stages (T1.23). The tenant id is still
   * required on every job.
   */
  tenantManaged<P extends object>(
    def: QueueDefinition<P>,
    handler: (job: ReceivedJob<P> & { tenantId: string }) => Promise<void>,
    options?: WorkOptions & { /** Heavy queue: per-tenant in-flight cap from `tenant_quota.ingest_concurrency` (fair share). */ fairShare?: boolean },
  ): Promise<void> {
    if (def.platform) throw new Error(`queue ${def.name} is a platform queue`);
    return this.add(def.name, async () => {
      await this.ensureQueue(def);
      await this.queue.work(
        def,
        async (job) => {
          if (!job.tenantId) throw new PermanentJobError(`job ${job.id} on ${def.name} has no tenantId`);
          if (await this.deferred(def, { ...job, tenantId: job.tenantId })) return;
          const release = options?.fairShare ? await this.acquireShare(def, { ...job, tenantId: job.tenantId }) : () => undefined;
          if (!release) return;
          try {
            await handler({ ...job, tenantId: job.tenantId });
          } finally {
            release();
          }
        },
        options,
      );
    });
  }

  platform<P extends object>(def: QueueDefinition<P>, handler: JobHandler<P>, options?: WorkOptions): Promise<void> {
    return this.add(def.name, async () => {
      await this.ensureQueue(def);
      await registerPlatformWorker(this.queue, def, handler, options);
    });
  }

  /** Platform-level cron (no tenant), e.g. metering or the heartbeat. */
  platformCron<P extends object>(
    def: QueueDefinition<P>,
    cron: string,
    payload: P,
    handler: JobHandler<P>,
    options?: WorkOptions,
  ): Promise<void> {
    return this.add(def.name, async () => {
      await this.ensureQueue(def);
      await registerPlatformWorker(this.queue, def, handler, options);
      await this.queue.schedule(def, cron, payload);
    });
  }

  /** Platform cron fanning out one job per active tenant to `options.target`. */
  tenantCron<P extends object>(options: TenantCronOptions<P>): Promise<void> {
    return this.add(`cron.${options.name}`, async () => {
      await this.ensureQueue(options.target);
      await registerTenantCron(this.queue, this.tenants, options);
    });
  }

  /**
   * Suspended tenants (D-39, T7.06): the job is not run, it is sent again to run in DEFER_SECONDS (the same payload),
   * so work resumes by itself after reactivation without burning retries. Returns true when deferred.
   */
  private async deferred<P extends object>(def: QueueDefinition<P>, job: { tenantId: string; payload: P; userId?: string | undefined }): Promise<boolean> {
    if (!(await this.tenants.isSuspended?.(job.tenantId))) return false;
    await this.queue.send(def, job.payload, { tenantId: job.tenantId, ...(job.userId ? { userId: job.userId } : {}), startAfter: DEFER_SECONDS });
    this.logger.debug(`tenant ${job.tenantId} is suspended: ${def.name} deferred ${DEFER_SECONDS}s`);
    return true;
  }

  /**
   * Fair share (D-34, T7.21): a tenant has at most `ingest_concurrency` heavy jobs in flight in this process (the weight of
   * its plan: a tenant with cap 4 gets four slots where a trial tenant gets two). A job over the cap is sent again to run in
   * FAIR_DEFER_SECONDS, which frees the worker slot for the other tenants instead of blocking it. Returns the release
   * function, or null when the job was deferred.
   */
  private async acquireShare<P extends object>(def: QueueDefinition<P>, job: { tenantId: string; payload: P; userId?: string | undefined }): Promise<(() => void) | null> {
    const cap = (await this.tenants.ingestConcurrency?.(job.tenantId)) ?? DEFAULT_TENANT_CONCURRENCY;
    const release = this.fairShare.tryAcquire(job.tenantId, cap);
    if (release) return release;
    await this.queue.send(def, job.payload, { tenantId: job.tenantId, ...(job.userId ? { userId: job.userId } : {}), startAfter: FAIR_DEFER_SECONDS });
    return null;
  }

  private enabled(name: string): boolean {
    return this.config.queues.length === 0 || this.config.queues.includes(name);
  }

  private async ensureQueue(def: QueueDefinition): Promise<void> {
    const dlq = def.options.deadLetter;
    if (dlq && !this.created.has(dlq)) {
      await this.queue.createQueue(defineQueue(dlq, { platform: def.platform }));
      this.created.add(dlq);
    }
    if (!this.created.has(def.name)) {
      await this.queue.createQueue(def);
      this.created.add(def.name);
    }
  }

  private async add(name: string, register: () => Promise<void>): Promise<void> {
    if (!this.enabled(name)) {
      this.logger.log(`queue ${name} not consumed by this replica (WORKER_QUEUES)`);
      return;
    }
    const run = async () => {
      await register();
      this.registered.push(name);
      this.logger.log(`consuming ${name}`);
    };
    if (this.started) await run();
    else this.pending.push(run);
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.start();
    this.started = true;
    for (const run of this.pending.splice(0)) await run();
    this.#ready();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue.stop({ graceful: true, timeoutMs: 30_000 });
  }
}
