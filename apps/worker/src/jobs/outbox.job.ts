import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { EventEnvelope } from '@dms/contracts';
import { DatabaseService, ENV, RECORDS_EVENT_TYPES, REALTIME_EVENT_TYPES, RealtimeNotifier, SEARCH_EVENT_TYPES, SearchIndexer, SEARCH_REINDEX } from '@dms/core';
import type { TenantTxRunner, Tx } from '@dms/db';
import { RelayDb } from '@dms/db/relay';
import { OUTBOX_CHANNEL, OutboxRelay, consumerQueue, markProcessed, pruneProcessed, type ConsumerSubscription } from '@dms/events';
import { defineQueue, type JobQueue } from '@dms/queue';
import { JobRegistry } from '../job-registry.js';
import { JOB_QUEUE, TENANT_TX_RUNNER } from '../tokens.js';

/** Consumers of the outbox (phase5-interfaces §5.1). */
export const CONSUMERS: readonly ConsumerSubscription[] = [
  { name: 'search', types: SEARCH_EVENT_TYPES },
  { name: 'realtime', types: REALTIME_EVENT_TYPES },
  // Email of new notifications (T13.02), handled by WorkflowJobs.
  { name: 'notifications', types: ['notification.created'] },
  // Retention clock and legal-hold membership of the document an event is about (T14.02, T14.04), handled by RecordsJobs.
  { name: 'records', types: RECORDS_EVENT_TYPES },
];
export const REALTIME_CONSUMER = consumerQueue('realtime');
export const SEARCH_CONSUMER = consumerQueue('search');
export const OUTBOX_PRUNE = defineQueue<{ days: number }>('outbox.prune', { platform: true, retryLimit: 2 });
export const PROCESSED_PRUNE = defineQueue<{ days: number }>('consumer.processed_prune', { retryLimit: 2 });
/** Fallback poll when a NOTIFY was missed (listener reconnecting). */
export const RELAY_POLL_MS = 1_000;

/**
 * Outbox relay and consumers (T5.01, T5.02). The relay (role dms_relay, cross-tenant) wakes on `NOTIFY dms_outbox`
 * or every second and turns outbox rows into `consumer.<name>` jobs; the `search` consumer re-projects documents in
 * the event's tenant, deduplicated through `processed_event`. `search.reindex` rebuilds a tenant's projection.
 */
@Injectable()
export class OutboxJobs implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly #log = new Logger('OutboxJobs');
  #relayDb: RelayDb | undefined;
  #relay: OutboxRelay | undefined;
  #timer: NodeJS.Timeout | undefined;
  #unlisten: (() => Promise<void>) | undefined;
  #running = false;
  #again = false;

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(TENANT_TX_RUNNER) private readonly runner: TenantTxRunner,
    @Inject(ENV) private readonly env: Env,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(SearchIndexer) private readonly indexer: SearchIndexer,
    @Inject(RealtimeNotifier) private readonly realtime: RealtimeNotifier,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenant(
      SEARCH_CONSUMER,
      async (job, trx) => {
        const env = job.payload.envelope as EventEnvelope;
        if (!(await markProcessed(trx as Tx, 'search', env))) return;
        await this.indexer.handle(trx as Tx, env);
      },
      { pollingIntervalSeconds: 0.5, batchSize: 5 },
    );
    await this.registry.tenant(
      REALTIME_CONSUMER,
      async (job, trx) => {
        const env = job.payload.envelope as EventEnvelope;
        if (!(await markProcessed(trx as Tx, 'realtime', env))) return;
        await this.realtime.handle(trx as Tx, env);
      },
      { pollingIntervalSeconds: 0.5, batchSize: 10 },
    );
    await this.registry.tenantManaged(SEARCH_REINDEX, async (job) => {
      const r = await this.indexer.reindexAll((fn) => this.runner.tx({ tenantId: job.tenantId }, fn));
      this.#log.log(`tenant ${job.tenantId}: search reindex: ${r.indexed} indexed, ${r.removed} removed`);
    });
    await this.registry.platformCron(OUTBOX_PRUNE, '15 3 * * *', { days: 7 }, async (job) => {
      const n = await this.relay()?.prune(job.payload.days);
      this.#log.log(`outbox: pruned ${n ?? 0} published rows`);
    });
    await this.registry.tenant(PROCESSED_PRUNE, async (job, trx) => {
      await pruneProcessed(trx as Tx, job.payload.days);
    });
    await this.registry.tenantCron({ name: 'processed-prune', cron: '25 3 * * *', target: PROCESSED_PRUNE, payloadFor: () => ({ days: 7 }) });
  }

  onApplicationBootstrap(): void {
    // After the registry has started the queue and registered the handlers (its hook may run after this one).
    void this.registry.ready
      .then(() => this.startRelay())
      .catch((e: unknown) => this.#log.error(`outbox relay did not start: ${(e as Error).message}`));
  }

  private async startRelay(): Promise<void> {
    // Only the replica that consumes the search queue relays (WORKER_QUEUES); several relays are safe (SKIP LOCKED).
    if (!this.registry.registered.includes(SEARCH_CONSUMER.name)) return;
    this.#relayDb = RelayDb.connect({ connectionString: this.env.DATABASE_URL_RELAY });
    this.#relay = new OutboxRelay(this.#relayDb, this.queue, () => CONSUMERS);
    await this.#relay.ensureQueues();
    this.#unlisten = await this.database.db.listen(
      OUTBOX_CHANNEL,
      () => void this.wake(),
      () => void this.wake(),
    );
    this.#timer = setInterval(() => void this.wake(), RELAY_POLL_MS);
    this.#timer.unref();
    void this.wake();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.#unlisten?.();
    await this.#relayDb?.destroy();
  }

  private relay(): OutboxRelay | undefined {
    return this.#relay;
  }

  /** Single-flight drain; a wake-up during a drain runs one more. */
  async wake(): Promise<void> {
    if (!this.#relay) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    try {
      do {
        this.#again = false;
        await this.#relay.drain();
      } while (this.#again);
    } catch (e) {
      this.#log.warn(`outbox relay failed: ${(e as Error).message}`);
    } finally {
      this.#running = false;
    }
  }
}
