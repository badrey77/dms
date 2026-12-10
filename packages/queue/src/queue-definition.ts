/**
 * Queue declarations (D-07, D-34). Every queue is declared once with `defineQueue` and registered
 * in a `QueueRegistry`; `platform: true` marks the only queues whose jobs carry no tenant.
 */

export type QueuePolicy = 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive';

export interface QueueOptions {
  /** Jobs run outside any tenant (metering, provisioning, cron triggers). Default false. */
  platform?: boolean;
  policy?: QueuePolicy;
  /** Retries after the first attempt (pg-boss `retryLimit`). Default 5 (PIPE §2.5). */
  retryLimit?: number;
  /** Seconds between retries (base when `retryBackoff`). Default 10. */
  retryDelay?: number;
  retryBackoff?: boolean;
  retryDelayMax?: number;
  /** Max seconds a job may stay active before it is retried/failed. Default 120. */
  expireInSeconds?: number;
  /** Seconds completed jobs are kept. */
  deleteAfterSeconds?: number;
  /** Name of the dead-letter queue (must itself be defined and created first). */
  deadLetter?: string;
  /** Payload validator, e.g. a Zod schema's `parse`. Runs on send and on receive. */
  parse?: (data: unknown) => unknown;
}

export interface QueueDefinition<P extends object = object> {
  readonly name: string;
  readonly platform: boolean;
  readonly options: Readonly<Omit<QueueOptions, 'platform' | 'parse'>>;
  readonly parse: ((data: unknown) => P) | undefined;
  /** Type carrier only; never set at runtime. */
  readonly _payload?: P;
}

export type PayloadOf<Q> = Q extends QueueDefinition<infer P> ? P : never;

const NAME_RE = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)*$/;

export const DEFAULT_QUEUE_OPTIONS = {
  retryLimit: 5,
  retryDelay: 10,
  retryBackoff: true,
  expireInSeconds: 120,
} as const;

export function defineQueue<P extends object = object>(name: string, options: QueueOptions = {}): QueueDefinition<P> {
  if (!NAME_RE.test(name) || name.length > 100) {
    throw new Error(`invalid queue name ${JSON.stringify(name)}: use dotted lowercase, e.g. ingest.scan`);
  }
  const { platform = false, parse, ...rest } = options;
  return Object.freeze({
    name,
    platform,
    options: Object.freeze({ ...DEFAULT_QUEUE_OPTIONS, ...rest }),
    parse: parse as ((data: unknown) => P) | undefined,
  });
}

/** All queues of a process; the worker creates them at start-up. */
export class QueueRegistry {
  private readonly queues = new Map<string, QueueDefinition>();

  register<P extends object>(def: QueueDefinition<P>): QueueDefinition<P> {
    const existing = this.queues.get(def.name);
    if (existing && existing !== (def as QueueDefinition)) throw new Error(`queue ${def.name} registered twice`);
    this.queues.set(def.name, def as QueueDefinition);
    return def;
  }

  get(name: string): QueueDefinition | undefined {
    return this.queues.get(name);
  }

  /** Dead-letter queues first so `deadLetter` references resolve on creation. */
  all(): QueueDefinition[] {
    const defs = [...this.queues.values()];
    const dlqNames = new Set(defs.map((d) => d.options.deadLetter).filter(Boolean));
    return [...defs.filter((d) => dlqNames.has(d.name)), ...defs.filter((d) => !dlqNames.has(d.name))];
  }
}
