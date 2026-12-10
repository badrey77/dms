import { PgBoss, fromKysely, type Db, type KyselyTransactionLike, type JobResult } from 'pg-boss';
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

/** Turns the opaque `tx` given to `send` into a pg-boss database handle. */
export type TxAdapter = (tx: unknown) => Db;

/**
 * Default: accepts a pg-boss `Db` (`executeSql`) or a Kysely transaction (`executeQuery`), which
 * is what `@dms/db`'s `Db.tx` hands to callbacks.
 */
export const defaultTxAdapter: TxAdapter = (tx) => {
  if (tx && typeof (tx as Db).executeSql === 'function') return tx as Db;
  if (tx && typeof (tx as KyselyTransactionLike).executeQuery === 'function') {
    return fromKysely(tx as KyselyTransactionLike);
  }
  throw new TypeError('send({ tx }) needs a Kysely transaction or an object with executeSql(text, values)');
};

export interface PgBossJobQueueOptions {
  boss: PgBoss;
  txAdapter?: TxAdapter;
  observer?: JobObserver;
  onError?: (error: unknown) => void;
}

export interface PgBossConnectionOptions {
  connectionString: string;
  /** Default `pgboss` (D-34: platform-level schema). */
  schema?: string;
  applicationName?: string;
  max?: number;
  /** Run maintenance/cron supervision in this process. Default true. */
  supervise?: boolean;
  /** Install/migrate the pgboss schema on start. Default true; false when migrations own it. */
  migrate?: boolean;
  /**
   * Issue `CREATE SCHEMA IF NOT EXISTS` on install. Default true. Set false when the schema already exists
   * (infra/postgres/init/03-pgboss.sql): the app roles have no CREATE on the database, and Postgres checks
   * that privilege even when the schema exists.
   */
  createSchema?: boolean;
}

/** `JobQueue` on pg-boss (D-07). */
export class PgBossJobQueue implements JobQueue {
  readonly boss: PgBoss;
  private readonly txAdapter: TxAdapter;
  private readonly observer: JobObserver | undefined;
  private started = false;

  constructor(options: PgBossJobQueueOptions) {
    this.boss = options.boss;
    this.txAdapter = options.txAdapter ?? defaultTxAdapter;
    this.observer = options.observer;
    const onError = options.onError ?? ((err: unknown) => console.error('[pg-boss]', err));
    this.boss.on('error', onError);
  }

  static fromConnection(
    conn: PgBossConnectionOptions,
    options: Omit<PgBossJobQueueOptions, 'boss'> = {},
  ): PgBossJobQueue {
    const boss = new PgBoss({
      connectionString: conn.connectionString,
      schema: conn.schema ?? 'pgboss',
      application_name: conn.applicationName ?? 'dms',
      ...(conn.max !== undefined && { max: conn.max }),
      supervise: conn.supervise ?? true,
      schedule: conn.supervise ?? true,
      migrate: conn.migrate ?? true,
      createSchema: conn.createSchema ?? true,
    });
    return new PgBossJobQueue({ ...options, boss });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.boss.start();
    this.started = true;
  }

  async stop(options: { graceful?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.boss.stop({ graceful: options.graceful ?? true, timeout: options.timeoutMs ?? 30_000 });
  }

  async createQueue(def: QueueDefinition): Promise<void> {
    if (await this.boss.getQueue(def.name)) return;
    await this.boss.createQueue(def.name, { ...def.options });
  }

  async send<P extends object>(def: QueueDefinition<P>, payload: P, options: SendOptions = {}): Promise<string | null> {
    const prepared = prepareSend(def, payload, options);
    return this.boss.send(def.name, prepared.envelope, {
      ...(prepared.singletonKey !== undefined && { singletonKey: prepared.singletonKey }),
      ...(options.singletonSeconds !== undefined && { singletonSeconds: options.singletonSeconds }),
      ...(options.startAfter !== undefined && { startAfter: options.startAfter }),
      ...(options.priority !== undefined && { priority: options.priority }),
      ...(options.id !== undefined && { id: options.id }),
      ...(prepared.groupId !== undefined && { group: { id: prepared.groupId } }),
      ...(options.tx !== undefined && { db: this.txAdapter(options.tx) }),
    });
  }

  async work<P extends object>(def: QueueDefinition<P>, handler: JobHandler<P>, options: WorkOptions = {}): Promise<string> {
    if (options.perTenantConcurrency !== undefined && def.platform) {
      throw new TenantContextError(`perTenantConcurrency makes no sense on platform queue ${def.name}`);
    }
    return this.boss.work<JobEnvelope<P>>(
      def.name,
      {
        batchSize: options.batchSize ?? 1,
        ...(options.localConcurrency !== undefined && { localConcurrency: options.localConcurrency }),
        ...(options.pollingIntervalSeconds !== undefined && { pollingIntervalSeconds: options.pollingIntervalSeconds }),
        ...(options.perTenantConcurrency !== undefined && { groupConcurrency: options.perTenantConcurrency }),
        perJobResults: true,
      },
      async (jobs) => {
        const results: JobResult[] = [];
        for (const job of jobs) {
          const settled = await processJob(def, job, handler, this.observer);
          results.push({
            id: job.id,
            status: settled.outcome,
            ...(settled.error !== undefined && { output: errorOutput(settled.error) }),
          });
        }
        return results;
      },
    );
  }

  async schedule<P extends object>(
    def: QueueDefinition<P>,
    cron: string,
    payload: P,
    options: ScheduleOptions = {},
  ): Promise<void> {
    if (!def.platform) {
      throw new TenantContextError(
        `only platform queues can be scheduled (${def.name}); use registerTenantCron to fan out per tenant`,
      );
    }
    const { envelope } = prepareSend(def, payload, {});
    await this.boss.schedule(def.name, cron, envelope, {
      ...(options.tz && { tz: options.tz }),
      ...(options.key && { key: options.key }),
    });
  }

  async stats(): Promise<QueueStats[]> {
    const queues = await this.boss.getQueues();
    return queues.map((q) => ({
      name: q.name,
      queued: q.queuedCount,
      active: q.activeCount,
      deferred: q.deferredCount,
    }));
  }
}
