import type { StageName } from '@dms/contracts';
import type { Tx } from '@dms/db';
import type { IngestJobRow } from '../capture/ingest-jobs.js';
import type { StageError } from './errors.js';

/** What a stage handler gets. `tx` opens a short tenant transaction; heavy I/O happens outside of it. */
export interface StageContext {
  tenantId: string;
  job: IngestJobRow;
  stage: StageName;
  attempt: number;
  traceparent: string | undefined;
  signal: AbortSignal;
  tx<T>(fn: (trx: Tx) => Promise<T>): Promise<T>;
}

/**
 * The result of `run`. The orchestrator applies it in ONE transaction together with the stage run row, the
 * job update and the next-stage enqueue (`advance`, T1.23):
 * - `commit(trx)` writes the stage's rows (and may call CoreIngestPort); its return value becomes the output;
 * - `fail` ends the job permanently (after `commit`, e.g. to mark a quarantined upload consumed);
 * - `afterCommit` runs once the transaction committed (best-effort cleanup such as deleting staging objects).
 */
export interface StageOutcome {
  output?: Record<string, unknown>;
  skipped?: boolean;
  commit?: (trx: Tx) => Promise<Record<string, unknown> | void>;
  fail?: StageError;
  /**
   * The stage needs a person (T9.22): its `commit` created the review item. The job stays at this stage with status
   * `review` and the document moves to `review`; the review submit queues the stage again (D-20).
   */
  hold?: boolean;
  afterCommit?: () => Promise<void>;
}

/** A pipeline stage (D-04). Handlers must be idempotent: a stage may run again after a crash or a retry. */
export interface StageHandler {
  readonly stage: StageName;
  run(ctx: StageContext): Promise<StageOutcome>;
}

/** Stages of a profile without a handler pass through as skipped. */
export class NotYetAvailableStage implements StageHandler {
  constructor(readonly stage: StageName) {}

  async run(): Promise<StageOutcome> {
    return { skipped: true, output: { reason: 'not configured yet' } };
  }
}
