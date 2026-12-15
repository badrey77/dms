/**
 * @dms/events: transactional outbox write side (T1.04, D-07, D-17, D-34). The relay (Phase 5) publishes the
 * rows; until then they accumulate harmlessly.
 */
import { EventRegistry, type EventEnvelope } from '@dms/contracts/events';
import type { Tx } from '@dms/db';

export class OutboxValidationError extends Error {
  override name = 'OutboxValidationError';
}

/**
 * Inserts validated envelopes into `outbox_event` inside the caller's transaction, so an event commits with
 * its business rows or not at all. RLS (WITH CHECK) guarantees `tenantId` is the transaction's tenant.
 */
export class OutboxWriter {
  constructor(private readonly registry: EventRegistry = new EventRegistry()) {}

  async write(trx: Tx, envelope: EventEnvelope): Promise<void> {
    let env: EventEnvelope;
    try {
      env = this.registry.parse(envelope);
    } catch (e) {
      throw new OutboxValidationError(`Outbox rejected ${String(envelope?.type)}: ${(e as Error).message}`);
    }
    if (!env.tenantId) throw new OutboxValidationError(`Outbox events are tenant-owned; ${env.type} has no tenantId`);
    await trx
      .insertInto('outbox_event')
      .values({
        tenant_id: env.tenantId,
        id: env.eventId,
        type: env.type,
        version: env.version,
        aggregate_type: env.aggregate.type,
        aggregate_id: env.aggregate.id,
        document_id: env.documentId ?? null,
        envelope: JSON.stringify(env),
        occurred_at: env.occurredAt,
      })
      .execute();
  }
}

export {
  CONSUMER_DLQ,
  OUTBOX_CHANNEL,
  OutboxRelay,
  consumerQueue,
  isProcessed,
  markProcessed,
  pruneProcessed,
  subscribed,
  type ConsumerJob,
  type ConsumerSubscription,
  type OutboxRelayOptions,
  type RelayResult,
} from './relay.js';
