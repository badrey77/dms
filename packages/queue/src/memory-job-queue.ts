import { randomUUID } from 'node:crypto';
import { prepareSend, TenantContextError, type JobEnvelope } from './envelope.js';
import type {
  JobHandler,
  JobObserver,
  JobQueue,
  QueueStats,
  ScheduleOptions,
  SendOptions,
  WorkOptions,
} from './job-queue.js';
import { errorOutput, processJob } from './process-job.js';
import type { QueueDefinition } from './queue-definition.js';

export type MemoryJobState = 'created' | 'active' | 'completed' | 'failed';

export interface MemoryJob {
  id: string;
  queue: string;
  data: JobEnvelope;
  state: MemoryJobState;
  retryCount: number;
  singletonKey: string | undefined;
  groupId: string | undefined;
  /** The `tx` passed to `send`, if any (lets tests assert transactional enqueue). */
  tx: unknown;
  output?: unknown;
}

/**
 * Deterministic in-process `JobQueue` for unit tests: nothing runs until `drain()`. Applies the
 * same envelope/tenant rules as `PgBossJobQueue` (shared `prepareSend`/`processJob`).
 */
export class MemoryJobQueue implements JobQueue {
  private readonly defs = new Map<string, QueueDefinition>();
  private readonly handlers = new Map<string, JobHandler<object>>();
  private readonly schedules = new Map<string, { cron: string; envelope: JobEnvelope; options: ScheduleOptions }>();
  readonly jobs: MemoryJob[] = [];

  constructor(private readonly observer?: JobObserver) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async createQueue(def: QueueDefinition): Promise<void> {
    if (def.options.deadLetter && !this.defs.has(def.options.deadLetter)) {
      throw new Error(`dead-letter queue ${def.options.deadLetter} must be created before ${def.name}`);
    }
    this.defs.set(def.name, def);
  }

  private requireQueue(name: string): QueueDefinition {
    const def = this.defs.get(name);
    if (!def) throw new Error(`queue ${name} does not exist`);
    return def;
  }

  async send<P extends object>(def: QueueDefinition<P>, payload: P, options: SendOptions = {}): Promise<string | null> {
    this.requireQueue(def.name);
    const prepared = prepareSend(def, payload, options);
    if (
      prepared.singletonKey !== undefined &&
      this.jobs.some(
        (j) =>
          j.queue === def.name && j.singletonKey === prepared.singletonKey && (j.state === 'created' || j.state === 'active'),
      )
    ) {
      return null;
    }
    const id = options.id ?? randomUUID();
    this.jobs.push({
      id,
      queue: def.name,
      data: prepared.envelope,
      state: 'created',
      retryCount: 0,
      singletonKey: prepared.singletonKey,
      groupId: prepared.groupId,
      tx: options.tx,
    });
    return id;
  }

  async work<P extends object>(def: QueueDefinition<P>, handler: JobHandler<P>, _options?: WorkOptions): Promise<string> {
    this.requireQueue(def.name);
    this.handlers.set(def.name, handler as JobHandler<object>);
    return `memory-worker:${def.name}`;
  }

  async schedule<P extends object>(
    def: QueueDefinition<P>,
    cron: string,
    payload: P,
    options: ScheduleOptions = {},
  ): Promise<void> {
    this.requireQueue(def.name);
    if (!def.platform) throw new TenantContextError(`only platform queues can be scheduled (${def.name})`);
    const { envelope } = prepareSend(def, payload, {});
    this.schedules.set(`${def.name}\u0000${options.key ?? ''}`, { cron, envelope, options });
  }

  /** Simulates the cron firing: enqueues the scheduled job(s) of a queue. */
  async fireSchedule(queue: string): Promise<void> {
    for (const [k, s] of this.schedules) {
      if (k.startsWith(`${queue}\u0000`)) {
        this.jobs.push({
          id: randomUUID(),
          queue,
          data: s.envelope,
          state: 'created',
          retryCount: 0,
          singletonKey: undefined,
          groupId: undefined,
          tx: undefined,
        });
      }
    }
  }

  scheduled(queue: string): { cron: string; options: ScheduleOptions }[] {
    return [...this.schedules.entries()].filter(([k]) => k.startsWith(`${queue}\u0000`)).map(([, s]) => s);
  }

  /** Runs jobs (including retries and jobs enqueued by handlers) until none is runnable. */
  async drain(maxIterations = 1000): Promise<void> {
    for (let i = 0; i < maxIterations; i++) {
      const job = this.jobs.find((j) => j.state === 'created' && this.handlers.has(j.queue));
      if (!job) return;
      const def = this.requireQueue(job.queue);
      job.state = 'active';
      const settled = await processJob(
        def,
        { id: job.id, data: job.data, retryCount: job.retryCount, signal: new AbortController().signal },
        this.handlers.get(job.queue) as JobHandler<object>,
        this.observer,
      );
      if (settled.outcome === 'completed') {
        job.state = 'completed';
        continue;
      }
      job.output = errorOutput(settled.error);
      if (settled.outcome === 'failed' && job.retryCount < (def.options.retryLimit ?? 0)) {
        job.retryCount += 1;
        job.state = 'created';
        continue;
      }
      job.state = 'failed';
      const dlq = def.options.deadLetter;
      if (dlq) {
        this.jobs.push({ ...job, id: randomUUID(), queue: dlq, state: 'created', retryCount: 0, singletonKey: undefined });
      }
    }
    throw new Error(`drain did not settle after ${maxIterations} jobs`);
  }

  async stats(): Promise<QueueStats[]> {
    return [...this.defs.keys()].map((name) => ({
      name,
      queued: this.jobs.filter((j) => j.queue === name && j.state === 'created').length,
      active: this.jobs.filter((j) => j.queue === name && j.state === 'active').length,
      deferred: 0,
    }));
  }

  jobsOf(queue: string): MemoryJob[] {
    return this.jobs.filter((j) => j.queue === queue);
  }
}
