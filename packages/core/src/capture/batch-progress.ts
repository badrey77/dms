import { BatchUpdated, createEvent } from '@dms/contracts/events';
import type { BatchCounts, BatchStatus } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { PipeEventsPort } from '../content/ports.js';

/** Job counts of a batch by state (one job per manifest row). */
export async function batchCounts(trx: Tx, batchId: string, total?: number): Promise<BatchCounts> {
  const { rows } = await sql<{ status: string; n: string }>`
    select status, count(*)::text as n from ingest_job where batch_id = ${batchId} group by status`.execute(trx);
  const by = new Map(rows.map((r) => [r.status, Number(r.n)]));
  const c = (s: string) => by.get(s) ?? 0;
  const sum = [...by.values()].reduce((a, b) => a + b, 0);
  return {
    total: total ?? sum,
    queued: c('queued'),
    running: c('running'),
    review: c('review'),
    completed: c('completed'),
    failed: c('failed'),
    cancelled: c('cancelled'),
  };
}

/** `running` while any job is open; once all are terminal: `completed`, `failed` (some failed) or `cancelled` (all cancelled). */
export function batchStatusOf(c: BatchCounts): BatchStatus {
  const open = c.queued + c.running + c.review;
  if (open > 0 || c.total === 0) return c.total === 0 ? 'open' : 'running';
  if (c.failed > 0) return 'failed';
  if (c.cancelled > 0 && c.completed === 0) return 'cancelled';
  return 'completed';
}

/**
 * Recomputes a batch's counts and status after one of its jobs changed state, and emits `batch.updated` when the status or
 * the counts differ from what was stored (the realtime consumer fans it out to the submitter). Runs in the caller's
 * transaction (the orchestrator's advance/fail transaction, or cancel). The batch row is locked so that concurrent jobs of
 * one batch serialize here.
 */
export async function refreshBatch(trx: Tx, events: PipeEventsPort, tenantId: string, batchId: string): Promise<void> {
  const batch = await trx
    .selectFrom('ingest_batch')
    .select(['status', 'counts', 'total', 'created_by'])
    .where('id', '=', batchId)
    .forUpdate()
    .executeTakeFirst();
  if (!batch) return;
  const counts = await batchCounts(trx, batchId, batch.total);
  const status = batchStatusOf(counts);
  const before = JSON.stringify(batch.counts ?? {});
  if (status === batch.status && before === JSON.stringify(counts)) return;
  await trx
    .updateTable('ingest_batch')
    .set({ status, counts: JSON.stringify(counts) })
    .where('id', '=', batchId)
    .execute();
  await events.emit(
    trx,
    createEvent(BatchUpdated, {
      tenantId,
      actor: { type: 'system', id: null, onBehalfOf: batch.created_by },
      aggregateId: batchId,
      payload: { batchId, status },
    }),
  );
}
