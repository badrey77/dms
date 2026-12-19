import { Logger } from '@nestjs/common';
import { PROFILE_STAGES, newId, type IngestError, type StageName } from '@dms/contracts';
import { IngestCompleted, IngestFailed, IngestStageChanged, createEvent } from '@dms/contracts/events';
import type { TenantContext, Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { refreshBatch } from '../capture/batch-progress.js';
import { MAX_JOB_ATTEMPTS, loadJob, type IngestJobRow } from '../capture/ingest-jobs.js';
import type { PipeAuditPort, PipeEventsPort } from '../content/ports.js';
import type { CoreIngestPort } from '../repository/core-ingest.port.js';
import { StageError, classifyError } from './errors.js';
import { STAGE_QUEUES, type StageJobPayload } from './queues.js';
import { NotYetAvailableStage, type StageHandler, type StageOutcome } from './stage.js';

export { MAX_JOB_ATTEMPTS };

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

export interface TxRunner {
  tx<T>(ctx: TenantContext, fn: (trx: Tx) => Promise<T>): Promise<T>;
}

/** A delivered stage job (from `ingest.<stage>`). */
export interface StageDelivery {
  tenantId: string;
  payload: StageJobPayload;
  /** 0 on the first delivery. */
  retryCount: number;
  /** The queue's retry limit: when `retryCount` reaches it, a retryable failure is final. */
  retryLimit: number;
  traceparent?: string | undefined;
  signal?: AbortSignal;
}

export type DeliveryResult = 'advanced' | 'completed' | 'failed' | 'retry' | 'stale' | 'review';

/** The stage after `stage` in the job's profile, or null at the end. */
export function nextStage(
  profile: keyof typeof PROFILE_STAGES,
  stage: StageName,
): StageName | null {
  const stages = PROFILE_STAGES[profile];
  const i = stages.indexOf(stage);
  return i >= 0 && i + 1 < stages.length ? stages[i + 1]! : null;
}

/**
 * Pipeline orchestrator (T1.23, PIPE §2.3). One queue per stage; for each delivery:
 *
 * 1. **start** (short tx, job row locked): ignore stale or duplicate deliveries (job finished, or already past
 *    this stage), enforce the attempt cap, close any attempt left `running` by a crashed worker, open a new
 *    stage run, and move the document `captured → processing` at the first post-register stage;
 * 2. **run** the handler outside any transaction (streams, ClamAV, sidecar);
 * 3. **advance** (one tx, job row locked again): the stage's own writes, the stage run, the job update and the
 *    next stage's enqueue (pg-boss in the same transaction) commit together, or not at all. A concurrent
 *    duplicate that lost the race finds the job already advanced and does nothing.
 *
 * Failures: permanent errors fail the job at once; retryable ones are rethrown for the queue to retry, and the
 * last allowed attempt fails the job. Jobs that expire or exhaust retries reach `ingest.dlq`, which fails the
 * job too ({@link deadLetter}). Failing a job records the error, moves a registered document to `failed`
 * (for check-ins CORE keeps the status and audits the failed version) and emits `ingest.failed`.
 */
export class PipelineOrchestrator {
  private readonly logger = new Logger(PipelineOrchestrator.name);
  private readonly handlers: Map<StageName, StageHandler>;

  constructor(
    private readonly runner: TxRunner,
    private readonly queue: JobQueue,
    private readonly core: CoreIngestPort,
    private readonly events: PipeEventsPort,
    private readonly audit: PipeAuditPort,
    handlers: StageHandler[],
  ) {
    this.handlers = new Map(handlers.map((h) => [h.stage, h]));
  }

  handlerFor(stage: StageName): StageHandler {
    return this.handlers.get(stage) ?? new NotYetAvailableStage(stage);
  }

  async handle(d: StageDelivery): Promise<DeliveryResult> {
    const { tenantId } = d;
    const { jobId, stage } = d.payload;
    const signal = d.signal ?? new AbortController().signal;

    const started = await this.runner.tx({ tenantId }, async (trx) => {
      const job = await loadJob(trx, jobId, { forUpdate: true });
      if (!job || TERMINAL.has(job.status) || job.status === 'review' || job.stage !== stage) return null;
      if (job.attempts >= MAX_JOB_ATTEMPTS) {
        await this.failJob(
          trx,
          tenantId,
          job,
          stage,
          new StageError('MAX_ATTEMPTS', `more than ${MAX_JOB_ATTEMPTS} stage attempts`),
          0,
        );
        return 'failed' as const;
      }
      await trx
        .updateTable('ingest_stage_run')
        .set({
          status: 'failed',
          finished_at: new Date(),
          error: JSON.stringify(
            errorJson(
              stage,
              new StageError(
                'STAGE_TIMEOUT',
                'attempt abandoned (worker stopped or job expired)',
                true,
              ),
              0,
            ),
          ),
        })
        .where('job_id', '=', jobId)
        .where('stage', '=', stage)
        .where('status', '=', 'running')
        .execute();
      const prev = await trx
        .selectFrom('ingest_stage_run')
        .select((eb) => eb.fn.max('attempt').as('n'))
        .where('job_id', '=', jobId)
        .where('stage', '=', stage)
        .executeTakeFirst();
      const attempt = Number(prev?.n ?? 0) + 1;
      await trx
        .insertInto('ingest_stage_run')
        .values({
          tenant_id: tenantId,
          id: newId(),
          job_id: jobId,
          stage,
          attempt,
          status: 'running',
          started_at: new Date(),
        })
        .execute();
      await trx
        .updateTable('ingest_job')
        .set({ status: 'running', attempts: job.attempts + 1 })
        .where('id', '=', jobId)
        .execute();
      await this.emitStage(trx, tenantId, job, stage, 'running');
      if (
        job.documentId &&
        job.profile !== 'new_version' &&
        this.isFirstAfterRegister(job, stage)
      ) {
        await this.core.requestTransition(trx, {
          ingestJobId: jobId,
          documentId: job.documentId,
          to: 'processing',
          stage,
        });
      }
      return { job: { ...job, status: 'running' as const, attempts: job.attempts + 1 }, attempt };
    });
    if (started === null) return 'stale';
    if (started === 'failed') return 'failed';
    const { job, attempt } = started;

    const ctx = {
      tenantId,
      job,
      stage,
      attempt,
      traceparent: d.traceparent ?? job.traceparent ?? undefined,
      signal,
      tx: <T>(fn: (trx: Tx) => Promise<T>) =>
        this.runner.tx({ tenantId, userId: job.createdBy }, fn),
    };

    let outcome: StageOutcome;
    let result: DeliveryResult;
    try {
      outcome = await this.handlerFor(stage).run(ctx);
      result = await this.advance(tenantId, job, stage, attempt, outcome);
    } catch (e) {
      const err = classifyError(e);
      const final = !err.retryable || d.retryCount >= d.retryLimit;
      this.logger.warn(
        `ingest ${jobId} ${stage} attempt ${attempt} failed (${err.code}${final ? ', final' : ', will retry'}): ${err.message}`,
      );
      await this.runner.tx({ tenantId }, async (trx) => {
        const current = await loadJob(trx, jobId, { forUpdate: true });
        if (!current || TERMINAL.has(current.status) || current.stage !== stage) return;
        await this.finishRun(
          trx,
          jobId,
          stage,
          attempt,
          'failed',
          null,
          errorJson(stage, err, attempt),
        );
        if (final) {
          await this.emitStage(trx, tenantId, current, stage, 'failed');
          await this.failJob(trx, tenantId, current, stage, err, attempt);
        } else await this.appendError(trx, current, stage, err, attempt);
      });
      if (!final) throw e;
      return 'failed';
    }
    if (outcome.afterCommit && result !== 'stale') {
      await outcome
        .afterCommit()
        .catch((e: unknown) =>
          this.logger.warn(`ingest ${jobId} ${stage} cleanup failed: ${(e as Error).message}`),
        );
    }
    return result;
  }

  /** `ingest.dlq`: a stage job expired or exhausted its retries. Fails the ingest job (idempotent). */
  async deadLetter(tenantId: string, payload: StageJobPayload): Promise<void> {
    await this.runner.tx({ tenantId }, async (trx) => {
      const job = await loadJob(trx, payload.jobId, { forUpdate: true });
      if (!job || TERMINAL.has(job.status) || job.stage !== payload.stage) return;
      const last = await trx
        .selectFrom('ingest_stage_run')
        .select(['attempt', 'status', 'error'])
        .where('job_id', '=', job.id)
        .where('stage', '=', payload.stage)
        .orderBy('attempt', 'desc')
        .executeTakeFirst();
      const lastError = last?.error as IngestError | null | undefined;
      const err =
        last?.status === 'running' || !lastError
          ? new StageError('STAGE_TIMEOUT', `stage ${payload.stage} did not finish in time`)
          : new StageError(lastError.code, lastError.message);
      if (last?.status === 'running')
        await this.finishRun(
          trx,
          job.id,
          payload.stage,
          last.attempt,
          'failed',
          null,
          errorJson(payload.stage, err, last.attempt),
        );
      await this.failJob(trx, tenantId, job, payload.stage, err, last?.attempt ?? 0);
    });
  }

  private isFirstAfterRegister(job: IngestJobRow, stage: StageName): boolean {
    const stages = PROFILE_STAGES[job.profile];
    return stages.indexOf(stage) === stages.indexOf('register') + 1;
  }

  /** The `advance` transaction (see class doc). */
  private advance(
    tenantId: string,
    job: IngestJobRow,
    stage: StageName,
    attempt: number,
    outcome: StageOutcome,
  ): Promise<DeliveryResult> {
    return this.runner.tx({ tenantId, userId: job.createdBy }, async (trx) => {
      const current = await loadJob(trx, job.id, { forUpdate: true });
      if (!current || TERMINAL.has(current.status) || current.stage !== stage) return 'stale';
      const committed = outcome.commit ? await outcome.commit(trx) : undefined;
      const output = { ...(outcome.output ?? {}), ...(committed ?? {}) };
      const fresh = (await loadJob(trx, job.id))!;
      if (outcome.fail) {
        await this.finishRun(
          trx,
          job.id,
          stage,
          attempt,
          'failed',
          output,
          errorJson(stage, outcome.fail, attempt),
        );
        await this.emitStage(trx, tenantId, fresh, stage, 'failed');
        await this.failJob(trx, tenantId, fresh, stage, outcome.fail, attempt);
        return 'failed';
      }
      await this.finishRun(
        trx,
        job.id,
        stage,
        attempt,
        outcome.skipped ? 'skipped' : 'done',
        output,
        null,
      );
      await this.emitStage(trx, tenantId, fresh, stage, outcome.skipped ? 'skipped' : 'done');
      if (outcome.hold) {
        await trx.updateTable('ingest_job').set({ status: 'review' }).where('id', '=', job.id).execute();
        if (fresh.documentId) {
          await this.core.requestTransition(trx, {
            ingestJobId: job.id,
            documentId: fresh.documentId,
            to: 'review',
            stage,
          });
        }
        return 'review';
      }
      const next = nextStage(fresh.profile, stage);
      if (next) {
        await trx.updateTable('ingest_job').set({ stage: next }).where('id', '=', job.id).execute();
        await this.queue.send(
          STAGE_QUEUES[next],
          { jobId: job.id, stage: next },
          {
            tenantId,
            userId: job.createdBy,
            tx: trx,
            singletonKey: `${job.id}:${next}`,
            ...(fresh.traceparent && { traceparent: fresh.traceparent }),
          },
        );
        return 'advanced';
      }
      await trx
        .updateTable('ingest_job')
        .set({ status: 'completed', completed_at: new Date() })
        .where('id', '=', job.id)
        .execute();
      await this.events.emit(
        trx,
        createEvent(IngestCompleted, {
          tenantId,
          actor: { type: 'system', id: null, onBehalfOf: job.createdBy },
          aggregateId: job.id,
          ...(fresh.documentId && { documentId: fresh.documentId }),
          ...(fresh.traceparent && { traceContext: { traceparent: fresh.traceparent } }),
          payload: {
            jobId: job.id,
            profile: fresh.profile,
            documentId: fresh.documentId,
            versionId: fresh.versionId,
            versionNo: fresh.versionNo,
          },
        }),
      );
      if (fresh.batchId) await refreshBatch(trx, this.events, tenantId, fresh.batchId);
      return 'completed';
    });
  }

  /** `ingest.stage_changed`: what the live "My imports" indicator and the pipeline monitor follow. */
  private async emitStage(
    trx: Tx,
    tenantId: string,
    job: IngestJobRow,
    stage: StageName,
    status: 'running' | 'done' | 'skipped' | 'failed',
  ): Promise<void> {
    await this.events.emit(
      trx,
      createEvent(IngestStageChanged, {
        tenantId,
        actor: { type: 'system', id: null, onBehalfOf: job.createdBy },
        aggregateId: job.id,
        ...(job.documentId && { documentId: job.documentId }),
        ...(job.traceparent && { traceContext: { traceparent: job.traceparent } }),
        payload: { jobId: job.id, profile: job.profile, stage, status, documentId: job.documentId },
      }),
    );
  }

  private async finishRun(
    trx: Tx,
    jobId: string,
    stage: StageName,
    attempt: number,
    status: 'done' | 'skipped' | 'failed',
    output: Record<string, unknown> | null,
    error: IngestError | null,
  ): Promise<void> {
    await trx
      .updateTable('ingest_stage_run')
      .set({
        status,
        finished_at: new Date(),
        output: output === null ? null : JSON.stringify(output),
        error: error === null ? null : JSON.stringify(error),
      })
      .where('job_id', '=', jobId)
      .where('stage', '=', stage)
      .where('attempt', '=', attempt)
      .execute();
  }

  private async appendError(
    trx: Tx,
    job: IngestJobRow,
    stage: StageName,
    err: StageError,
    attempt: number,
  ): Promise<void> {
    await trx
      .updateTable('ingest_job')
      .set({ errors: JSON.stringify([...job.errors, errorJson(stage, err, attempt)]) })
      .where('id', '=', job.id)
      .execute();
  }

  private async failJob(
    trx: Tx,
    tenantId: string,
    job: IngestJobRow,
    stage: StageName,
    err: StageError,
    attempt: number,
  ): Promise<void> {
    await trx
      .updateTable('ingest_job')
      .set({
        status: 'failed',
        completed_at: new Date(),
        errors: JSON.stringify([...job.errors, errorJson(stage, err, attempt)]),
      })
      .where('id', '=', job.id)
      .execute();
    // For new_version jobs CORE keeps the document status and audits document.version_processing_failed.
    if (job.documentId) {
      await this.core.requestTransition(trx, {
        ingestJobId: job.id,
        documentId: job.documentId,
        to: 'failed',
        stage,
        reason: err.code,
      });
    }
    await this.audit.record(trx, {
      action: 'ingest.failed',
      actorId: null,
      resourceType: 'ingest_job',
      resourceId: job.id,
      ...(job.documentId && { documentId: job.documentId }),
      details: { stage, code: err.code, message: err.message, submittedBy: job.createdBy },
    });
    await this.events.emit(
      trx,
      createEvent(IngestFailed, {
        tenantId,
        actor: { type: 'system', id: null, onBehalfOf: job.createdBy },
        aggregateId: job.id,
        ...(job.documentId && { documentId: job.documentId }),
        payload: {
          jobId: job.id,
          profile: job.profile,
          stage,
          code: err.code,
          documentId: job.documentId,
        },
      }),
    );
    if (job.batchId) await refreshBatch(trx, this.events, tenantId, job.batchId);
  }
}

function errorJson(stage: StageName, err: StageError, attempt: number): IngestError {
  return {
    stage,
    code: err.code,
    message: err.message.slice(0, 2000),
    attempt: Math.max(1, attempt),
    retryable: err.retryable,
    at: new Date().toISOString(),
  };
}
