import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { JobObserver, JobOutcome, JobQueue } from '@dms/queue';

/**
 * Worker Prometheus metrics. Labels are queue and outcome only: never tenant ids
 * (high-cardinality rule, T0.04).
 */
export class WorkerMetrics implements JobObserver {
  readonly registry = new Registry();
  private readonly settled: Counter<'queue' | 'outcome'>;
  private readonly duration: Histogram<'queue'>;
  private queue: JobQueue | undefined;

  constructor(options: { defaultMetrics?: boolean } = {}) {
    if (options.defaultMetrics ?? true) collectDefaultMetrics({ register: this.registry, prefix: 'dms_worker_' });
    this.settled = new Counter({
      name: 'dms_jobs_settled_total',
      help: 'Jobs settled by this worker, by queue and outcome',
      labelNames: ['queue', 'outcome'],
      registers: [this.registry],
    });
    this.duration = new Histogram({
      name: 'dms_job_duration_seconds',
      help: 'Handler duration per queue',
      labelNames: ['queue'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
      registers: [this.registry],
    });
    const currentQueue = (): JobQueue | undefined => this.queue;
    new Gauge({
      name: 'dms_queue_depth',
      help: 'Jobs per queue and state, read from the queue at scrape time',
      labelNames: ['queue', 'state'],
      registers: [this.registry],
      async collect() {
        const queue = currentQueue();
        if (!queue) return;
        this.reset();
        for (const s of await queue.stats()) {
          this.set({ queue: s.name, state: 'queued' }, s.queued);
          this.set({ queue: s.name, state: 'active' }, s.active);
          this.set({ queue: s.name, state: 'deferred' }, s.deferred);
        }
      },
    });
  }

  /** Enables the queue-depth gauge. */
  attachQueue(queue: JobQueue): void {
    this.queue = queue;
  }

  onJobSettled(event: { queue: string; outcome: JobOutcome; durationMs: number }): void {
    this.settled.inc({ queue: event.queue, outcome: event.outcome });
    this.duration.observe({ queue: event.queue }, event.durationMs / 1000);
  }
}
