import { TenantContextError } from './envelope.js';
import type { JobHandler, JobQueue, ReceivedJob, WorkOptions } from './job-queue.js';
import type { QueueDefinition } from './queue-definition.js';

/**
 * Opens a tenant-scoped transaction (D-33 `Db.tx`): sets `app.tenant_id` / `app.user_id`
 * transaction-locally, runs `fn`, commits. Implemented by `@dms/db`; the queue package only
 * depends on this shape.
 */
export interface TenantTxRunner {
  tx<T>(ctx: { tenantId: string; userId?: string }, fn: (trx: unknown) => Promise<T>): Promise<T>;
}

/** A tenant job as seen by its handler: tenant id is guaranteed. */
export interface TenantJob<P extends object> extends ReceivedJob<P> {
  tenantId: string;
}

/**
 * Handler running inside the job tenant's transaction. `trx` is the runner's transaction; pass it
 * as `send(..., { tx: trx })` to enqueue follow-up work atomically.
 */
export type TenantJobHandler<P extends object> = (job: TenantJob<P>, trx: unknown) => Promise<void>;

/** Wraps a tenant handler so each job runs in `runner.tx({tenantId, userId})` (D-34). */
export function withTenantTx<P extends object>(
  runner: TenantTxRunner,
  def: QueueDefinition<P>,
  handler: TenantJobHandler<P>,
): JobHandler<P> {
  if (def.platform) throw new TenantContextError(`queue ${def.name} is a platform queue; use registerPlatformWorker`);
  return async (job) => {
    const tenantId = job.tenantId;
    if (!tenantId) throw new TenantContextError(`job ${job.id} on ${def.name} has no tenantId`);
    await runner.tx({ tenantId, ...(job.userId && { userId: job.userId }) }, (trx) =>
      handler({ ...job, tenantId }, trx),
    );
  };
}

/** Registers a tenant-queue worker whose handler always runs in the job tenant's transaction. */
export function registerTenantWorker<P extends object>(
  queue: JobQueue,
  runner: TenantTxRunner,
  def: QueueDefinition<P>,
  handler: TenantJobHandler<P>,
  options?: WorkOptions,
): Promise<string> {
  return queue.work(def, withTenantTx(runner, def, handler), options);
}

/** Registers a worker on a `platform: true` queue (no tenant transaction is opened). */
export function registerPlatformWorker<P extends object>(
  queue: JobQueue,
  def: QueueDefinition<P>,
  handler: JobHandler<P>,
  options?: WorkOptions,
): Promise<string> {
  if (!def.platform) throw new TenantContextError(`queue ${def.name} is a tenant queue; use registerTenantWorker`);
  return queue.work(def, handler, options);
}
