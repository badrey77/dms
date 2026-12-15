/**
 * Outbox relay and consumer framework (T5.01, D-07, D-17, D-34).
 *
 * - The relay reads every tenant's unpublished `outbox_event` rows as `dms_relay` (BYPASSRLS), claims a batch
 *   `FOR UPDATE SKIP LOCKED` in `seq` order, sends one job per subscribed consumer to `consumer.<name>` **in the same
 *   transaction** (pg-boss lives in the same database), and sets `published_at`. A crash before commit publishes
 *   nothing; after commit, everything. Delivery is at-least-once.
 * - Consumers run in the event's tenant (the job carries `tenantId`) and dedupe redelivery through
 *   `processed_event (tenant_id, consumer, event_id)` ({@link markProcessed}).
 * - Failed consumer jobs retry with backoff, then land in the dead-letter queue `consumer.dlq`.
 */
import type { EventEnvelope } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import type { RelayDb, RelayTx } from '@dms/db/relay';
import { defineQueue, type JobQueue, type QueueDefinition } from '@dms/queue';

/** NOTIFY channel fired (empty payload) by every statement inserting into `outbox_event` (migration 0019). */
export const OUTBOX_CHANNEL = 'dms_outbox';

/** The job a consumer receives: the whole validated envelope (payloads are thin). */
export interface ConsumerJob {
  eventId: string;
  type: string;
  envelope: EventEnvelope;
}

export const CONSUMER_DLQ: QueueDefinition<ConsumerJob> = defineQueue<ConsumerJob>('consumer.dlq', { retryLimit: 0, deleteAfterSeconds: 14 * 24 * 3600 });

const CONSUMER_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const queues = new Map<string, QueueDefinition<ConsumerJob>>();

/** The pg-boss queue of a consumer: 5 retries with exponential backoff (5 s … 5 min), then `consumer.dlq`. */
export function consumerQueue(name: string): QueueDefinition<ConsumerJob> {
  if (!CONSUMER_NAME_RE.test(name)) throw new Error(`invalid consumer name ${JSON.stringify(name)}`);
  let q = queues.get(name);
  if (!q) {
    q = defineQueue<ConsumerJob>(`consumer.${name}`, {
      retryLimit: 5,
      retryDelay: 5,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 600,
      deadLetter: CONSUMER_DLQ.name,
    });
    queues.set(name, q);
  }
  return q;
}

/** Which event types a consumer receives (`'*'` = all). */
export interface ConsumerSubscription {
  name: string;
  types: readonly string[] | '*';
}

export function subscribed(sub: ConsumerSubscription, type: string): boolean {
  return sub.types === '*' || sub.types.includes(type);
}

export interface RelayResult {
  /** Outbox rows claimed and marked published. */
  claimed: number;
  /** Consumer jobs sent. */
  sent: number;
}

export interface OutboxRelayOptions {
  batchSize?: number;
}

/**
 * Publishes outbox rows to the consumer queues. One instance per worker process; several replicas are safe
 * (SKIP LOCKED: each row is claimed by one transaction).
 */
export class OutboxRelay {
  readonly #batch: number;

  constructor(
    private readonly relay: RelayDb,
    private readonly queue: JobQueue,
    private readonly subscriptions: () => readonly ConsumerSubscription[],
    opts: OutboxRelayOptions = {},
  ) {
    this.#batch = opts.batchSize ?? 200;
  }

  /** Create the consumer queues (DLQ first). Idempotent; call after `queue.start()`. */
  async ensureQueues(): Promise<void> {
    await this.queue.createQueue(CONSUMER_DLQ);
    for (const s of this.subscriptions()) await this.queue.createQueue(consumerQueue(s.name));
  }

  /** Publish one batch. */
  async relayOnce(): Promise<RelayResult> {
    const subs = this.subscriptions();
    return this.relay.relayTx(async (trx) => {
      const rows = await sql<{ tenant_id: string; id: string; type: string; envelope: EventEnvelope }>`
        select tenant_id, id, type, envelope
          from outbox_event
         where published_at is null
         order by seq
         for update skip locked
         limit ${this.#batch}`.execute(trx);
      if (!rows.rows.length) return { claimed: 0, sent: 0 };
      let sent = 0;
      for (const r of rows.rows) {
        for (const s of subs) {
          if (!subscribed(s, r.type)) continue;
          await this.queue.send(consumerQueue(s.name), { eventId: r.id, type: r.type, envelope: r.envelope }, { tenantId: r.tenant_id, tx: trx as RelayTx });
          sent += 1;
        }
      }
      await sql`
        update outbox_event o
           set published_at = now(), attempts = o.attempts + 1
          from unnest(${sql.val(rows.rows.map((r) => r.tenant_id))}::uuid[], ${sql.val(rows.rows.map((r) => r.id))}::uuid[]) as c(tenant_id, id)
         where o.tenant_id = c.tenant_id and o.id = c.id`.execute(trx);
      return { claimed: rows.rows.length, sent };
    });
  }

  /** Publish until the outbox is empty (or `maxBatches` were sent). */
  async drain(maxBatches = 50): Promise<RelayResult> {
    const total: RelayResult = { claimed: 0, sent: 0 };
    for (let i = 0; i < maxBatches; i += 1) {
      const r = await this.relayOnce();
      total.claimed += r.claimed;
      total.sent += r.sent;
      if (r.claimed < this.#batch) break;
    }
    return total;
  }

  /** Delete rows published more than `days` ago. Returns how many. */
  async prune(days = 7): Promise<number> {
    return this.relay.relayTx(async (trx) => {
      const r = await sql`delete from outbox_event where published_at < now() - make_interval(days => ${days})`.execute(trx);
      return Number(r.numAffectedRows ?? 0n);
    });
  }

  /** Age in seconds of the oldest unpublished row (0 when none): the outbox lag metric. */
  async lagSeconds(): Promise<number> {
    return this.relay.relayTx(async (trx) => {
      const r = await sql<{ s: number | null }>`select extract(epoch from now() - min(created_at))::float8 as s from outbox_event where published_at is null`.execute(trx);
      return Math.max(0, r.rows[0]?.s ?? 0);
    });
  }
}

/**
 * Consumer idempotency: records `envelope.eventId` as processed by `consumer` in the caller's tenant transaction.
 * Returns false when it already was (redelivery: skip the work). Run it in the transaction that applies the event,
 * so a failure rolls both back.
 */
export async function markProcessed(trx: Tx, consumer: string, envelope: Pick<EventEnvelope, 'eventId' | 'type'>): Promise<boolean> {
  const r = await sql<{ id: string }>`
    insert into processed_event (tenant_id, id, consumer, event_id, event_type)
    values (app_current_tenant(), gen_random_uuid(), ${consumer}, ${envelope.eventId}::uuid, ${envelope.type})
    on conflict (tenant_id, consumer, event_id) do nothing
    returning id`.execute(trx);
  return r.rows.length > 0;
}

/** Whether the event was already processed by `consumer` (read-only check before expensive work). */
export async function isProcessed(trx: Tx, consumer: string, eventId: string): Promise<boolean> {
  const r = await sql<{ one: number }>`select 1 as one from processed_event where consumer = ${consumer} and event_id = ${eventId}::uuid`.execute(trx);
  return r.rows.length > 0;
}

/** Prune the tenant's `processed_event` rows older than `days` (per-tenant cron). */
export async function pruneProcessed(trx: Tx, days = 7): Promise<number> {
  const r = await sql`delete from processed_event where processed_at < now() - make_interval(days => ${days})`.execute(trx);
  return Number(r.numAffectedRows ?? 0n);
}
