import type { JobQueue } from './job-queue.js';
import { defineQueue, type QueueDefinition } from './queue-definition.js';
import { registerPlatformWorker } from './tenant-tx.js';

/**
 * Source of tenants that should receive scheduled work (status `active`; suspended tenants are
 * deferred, D-34/D-39). Implemented by `core/tenancy` through `Db.platformTx`.
 */
export interface ActiveTenantProvider {
  listActiveTenantIds(): Promise<string[]>;
  /** True when the tenant is suspended: its queued jobs are deferred, not run (D-39). Optional; absent = never. */
  isSuspended?(tenantId: string): Promise<boolean>;
  /** Effective in-flight cap of the tenant's heavy jobs (`tenant_quota.ingest_concurrency`, D-38). Optional; absent = default. */
  ingestConcurrency?(tenantId: string): Promise<number | null>;
}

export interface FanOutOptions<P extends object> {
  target: QueueDefinition<P>;
  payloadFor: (tenantId: string) => P;
  /** Singleton key per tenant (namespaced `<tenantId>:<key>` by `send`). Default: target name. */
  singletonKey?: string;
  singletonSeconds?: number;
}

export interface FanOutResult {
  tenants: number;
  sent: number;
  /** Suppressed by the per-tenant singleton (previous run still pending). */
  deduplicated: number;
  failed: { tenantId: string; error: unknown }[];
}

/**
 * Sends one job per active tenant (D-34). A failure for one tenant never blocks the others;
 * failures are returned, not thrown.
 */
export async function fanOutToTenants<P extends object>(
  queue: JobQueue,
  tenants: ActiveTenantProvider,
  options: FanOutOptions<P>,
): Promise<FanOutResult> {
  if (options.target.platform) throw new Error(`fan-out target ${options.target.name} must be a tenant queue`);
  const ids = await tenants.listActiveTenantIds();
  const result: FanOutResult = { tenants: ids.length, sent: 0, deduplicated: 0, failed: [] };
  for (const tenantId of ids) {
    try {
      const id = await queue.send(options.target, options.payloadFor(tenantId), {
        tenantId,
        singletonKey: options.singletonKey ?? options.target.name,
        ...(options.singletonSeconds !== undefined && { singletonSeconds: options.singletonSeconds }),
      });
      if (id) result.sent += 1;
      else result.deduplicated += 1;
    } catch (error) {
      result.failed.push({ tenantId, error });
    }
  }
  return result;
}

export interface TenantCronOptions<P extends object> extends FanOutOptions<P> {
  /** Schedule name; the trigger queue is `cron.<name>` (platform). */
  name: string;
  cron: string;
  tz?: string;
  onResult?: (result: FanOutResult) => void;
}

/**
 * Platform cron that fans out to every active tenant: creates the platform trigger queue
 * `cron.<name>`, schedules it, and registers its worker. The target queue's own worker (registered
 * with `registerTenantWorker`) then runs per tenant inside `Db.tx`.
 */
export async function registerTenantCron<P extends object>(
  queue: JobQueue,
  tenants: ActiveTenantProvider,
  options: TenantCronOptions<P>,
): Promise<QueueDefinition<Record<string, never>>> {
  const trigger = defineQueue<Record<string, never>>(`cron.${options.name}`, {
    platform: true,
    policy: 'singleton',
    retryLimit: 2,
    expireInSeconds: 300,
  });
  await queue.createQueue(options.target);
  await queue.createQueue(trigger);
  await registerPlatformWorker(queue, trigger, async () => {
    const result = await fanOutToTenants(queue, tenants, options);
    options.onResult?.(result);
    if (result.failed.length > 0 && result.sent === 0 && result.deduplicated === 0) {
      throw new AggregateError(
        result.failed.map((f) => f.error),
        `fan-out ${options.name} failed for every tenant`,
      );
    }
  });
  await queue.schedule(trigger, options.cron, {}, options.tz ? { tz: options.tz } : {});
  return trigger;
}
