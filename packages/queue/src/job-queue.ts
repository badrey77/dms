import type { QueueDefinition } from './queue-definition.js';

export interface SendOptions {
  /** Required unless the queue is `platform: true`; forbidden on platform queues. */
  tenantId?: string;
  userId?: string;
  traceparent?: string;
  /**
   * Enqueue inside the caller's transaction (D-07: stage chaining in one tx). Accepts the `trx`
   * handed out by `Db.tx` (a Kysely transaction) or anything with `executeSql(text, values)`.
   */
  tx?: unknown;
  /** Deduplication key; namespaced per tenant automatically. */
  singletonKey?: string;
  singletonSeconds?: number;
  /** Date, ISO string, or delay in seconds. */
  startAfter?: Date | string | number;
  priority?: number;
  /** Explicit job id (UUID) for idempotent sends. */
  id?: string;
}

export interface ReceivedJob<P extends object = object> {
  id: string;
  queue: string;
  /** `null` on platform queues. */
  tenantId: string | null;
  userId: string | undefined;
  traceparent: string | undefined;
  payload: P;
  /** 0 on the first attempt. */
  retryCount: number;
  /** Aborted when the job expires or the worker stops. */
  signal: AbortSignal;
}

export type JobHandler<P extends object = object> = (job: ReceivedJob<P>) => Promise<void>;

export interface WorkOptions {
  /** Jobs fetched per poll (each still handled and settled individually). Default 1. */
  batchSize?: number;
  /** Parallel fetch loops in this process. Default 1. */
  localConcurrency?: number;
  /** Max jobs active per tenant across all workers (D-34 fairness). */
  perTenantConcurrency?: number;
  pollingIntervalSeconds?: number;
}

export interface ScheduleOptions {
  /** IANA time zone for the cron expression. Default UTC. */
  tz?: string;
  /** Distinguishes several schedules on one queue. */
  key?: string;
}

export interface QueueStats {
  name: string;
  queued: number;
  active: number;
  deferred: number;
}

export type JobOutcome = 'completed' | 'failed' | 'deadletter';

/** Hook for metrics/logging; never receives tenant ids as labels to keep cardinality low. */
export interface JobObserver {
  onJobSettled(event: { queue: string; outcome: JobOutcome; durationMs: number; error?: unknown }): void;
}

/**
 * Queue port (D-07). Adapters: `PgBossJobQueue` (production), `MemoryJobQueue` (tests).
 */
export interface JobQueue {
  start(): Promise<void>;
  stop(options?: { graceful?: boolean; timeoutMs?: number }): Promise<void>;
  /** Idempotent; creates the queue with its retry/expiry/dead-letter policy. */
  createQueue(def: QueueDefinition): Promise<void>;
  /** Returns the job id, or `null` when suppressed by a singleton key. */
  send<P extends object>(def: QueueDefinition<P>, payload: P, options?: SendOptions): Promise<string | null>;
  /** Registers a handler; returns a worker id. */
  work<P extends object>(def: QueueDefinition<P>, handler: JobHandler<P>, options?: WorkOptions): Promise<string>;
  /** Cron schedule; only for `platform: true` queues (tenant work fans out, see `fanOutToTenants`). */
  schedule<P extends object>(def: QueueDefinition<P>, cron: string, payload: P, options?: ScheduleOptions): Promise<void>;
  stats(): Promise<QueueStats[]>;
}
