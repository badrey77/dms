import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  INGEST_OPERATE_PERMISSIONS,
  INGEST_READ_PERMISSIONS,
  PROFILE_STAGES,
  decodeCursor,
  encodeCursor,
  newId,
  IngestJobStatus,
  StageName,
  type AdminJobsQuery,
  type BulkRetryResult,
  type CreateIngestRequest,
  type DuplicatePolicy,
  type IngestJob,
  type IngestJobPage,
  type IngestManifest,
  type IngestProfile,
  type IngestSource,
  type ListIngestQuery,
  type PipelineStats,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { RequestContext } from '../context/request-context.js';
import {
  PIPE_ACCESS_PORT,
  PIPE_AUDIT_PORT,
  PIPE_EVENTS_PORT,
  type PipeAccessPort,
  type PipeAuditPort,
  type PipeEventsPort,
} from '../content/ports.js';
import { refreshBatch } from './batch-progress.js';
import { UploadsService, requestHash } from '../content/uploads.service.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { STAGE_QUEUES } from '../pipeline/queues.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../repository/core-ingest.port.js';
import {
  failureOf,
  isCancellable,
  isRetryable,
  jobQuery,
  loadItems,
  loadJob,
  loadRuns,
  toIngestJobDto,
  toJobRow,
  type IngestJobRow,
} from './ingest-jobs.js';

/** What every entry point (API, check-in, later pollers) passes to create a job. */
export interface CreateIngestJobInput {
  userId: string;
  source: IngestSource;
  uploadIds: string[];
  target: { kind: 'folder'; folderId: string } | { kind: 'document'; documentId: string };
  profile?: IngestProfile;
  duplicatePolicy?: DuplicatePolicy;
  comment?: string;
  /** OCR language option (tesseract spec or `auto`), see `OcrLanguageResolver`. */
  ocrLanguage?: string;
  /** Capture manifest (T9.21). */
  manifest?: IngestManifest;
  /** Bulk batch the job belongs to (T10.20). */
  batchId?: string;
  /** The job's document is linked to the document of another job once both exist (T10.22). */
  link?: { jobId: string; type: 'attachment_of' };
  idempotencyKey?: string;
  requestHash?: string;
  traceparent?: string;
  /** The caller already checked rights on the target in this transaction (CORE check-in). */
  rightsChecked?: boolean;
}

/** Profiles whose stages exist in this phase (D-04: `full`/`eform` need the B3 stages). */
const SUPPORTED_PROFILES: readonly IngestProfile[] = ['minimal', 'full', 'new_version'];

const ListCursor = z.object({ t: z.string(), id: z.uuid() });

/**
 * Capture entry (T1.22, D-03): every new original becomes an `ingest_job`. Creating a job checks rights on
 * the target, claims the uploads (an upload feeds one job only) and enqueues the first stage in the same
 * transaction, so a job exists if and only if its first stage is queued.
 */
@Injectable()
export class IngestService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    private readonly uploads: UploadsService,
    @Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort,
  ) {}

  /**
   * `POST /ingest` as multipart/form-data (one small file, < DIRECT_INGEST_MAX_BYTES): stores the file as a
   * `direct` upload and creates the job in one transaction. Replays return the first job without storing again.
   */
  async createDirect(
    file: { filename: string; contentType: string; data: Uint8Array },
    fields: { targetFolderId: string; comment?: string | undefined; ocrLanguage?: string | undefined },
    idempotencyKey: string,
    opts: { traceparent?: string } = {},
  ): Promise<{ job: IngestJob; created: boolean }> {
    const userId = this.ctx.requirePrincipal().userId;
    const hash = requestHash({
      ...fields,
      filename: file.filename,
      sha256: createHash('sha256').update(file.data).digest('hex'),
    });
    return this.db.tx(async (trx) => {
      const existing = await jobQuery(trx)
        .select('request_hash')
        .where('created_by', '=', userId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (existing) {
        if (existing.request_hash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED');
        return { job: await this.dto(trx, existing.id), created: false };
      }
      await this.access.assertCanCreateInFolder(trx, userId, fields.targetFolderId);
      const uploadId = await this.uploads.createDirect(trx, file);
      return this.createJob(trx, {
        userId,
        source: 'upload',
        uploadIds: [uploadId],
        target: { kind: 'folder', folderId: fields.targetFolderId },
        ...(fields.comment !== undefined && { comment: fields.comment }),
        ...(fields.ocrLanguage && { ocrLanguage: fields.ocrLanguage }),
        idempotencyKey,
        requestHash: hash,
        ...(opts.traceparent && { traceparent: opts.traceparent }),
      });
    });
  }

  /** `POST /ingest` (JSON body). Replays of the Idempotency-Key return the same job. */
  async create(
    body: CreateIngestRequest,
    idempotencyKey: string,
    opts: { traceparent?: string } = {},
  ): Promise<{ job: IngestJob; created: boolean }> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx((trx) =>
      this.createJob(trx, {
        userId,
        source: 'upload',
        uploadIds: body.uploadIds,
        target: body.targetFolderId
          ? { kind: 'folder', folderId: body.targetFolderId }
          : { kind: 'document', documentId: body.targetDocumentId! },
        ...(body.profile && { profile: body.profile }),
        ...(body.duplicatePolicy && { duplicatePolicy: body.duplicatePolicy }),
        ...(body.comment !== undefined && { comment: body.comment }),
        ...(body.ocrLanguage && { ocrLanguage: body.ocrLanguage }),
        ...(body.manifest && { manifest: body.manifest }),
        idempotencyKey,
        requestHash: requestHash(body),
        ...(opts.traceparent && { traceparent: opts.traceparent }),
      }),
    );
  }

  /**
   * Creates a job in the caller's transaction (also used by CORE's check-in, T1.09, with
   * `target.kind = 'document'`, `source = 'checkin'`). Idempotent on (user, idempotencyKey).
   */
  async createJob(
    trx: Tx,
    input: CreateIngestJobInput,
  ): Promise<{ job: IngestJob; created: boolean }> {
    // From the transaction, not the request context: CORE's check-in and workers call this too.
    const tenantId = await currentTenant(trx);
    if (input.idempotencyKey) {
      const existing = await jobQuery(trx)
        .select('request_hash')
        .where('created_by', '=', input.userId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirst();
      if (existing) {
        if (input.requestHash && existing.request_hash !== input.requestHash)
          throw new AppError('IDEMPOTENCY_KEY_REUSED');
        return { job: await this.dto(trx, existing.id), created: false };
      }
    }

    const profile = input.profile ?? (input.target.kind === 'folder' ? 'full' : 'new_version');
    if (!SUPPORTED_PROFILES.includes(profile))
      throw new AppError('VALIDATION_FAILED', `profile ${profile} is not available yet`);
    if ((profile === 'new_version') !== (input.target.kind === 'document')) {
      throw new AppError(
        'VALIDATION_FAILED',
        'profile new_version goes with targetDocumentId, other profiles with targetFolderId',
      );
    }
    if (input.uploadIds.length !== 1)
      throw new AppError('VALIDATION_FAILED', 'one upload per ingest job (one document per job)');
    if (new Set(input.uploadIds).size !== input.uploadIds.length)
      throw new AppError('VALIDATION_FAILED', 'duplicate uploadIds');

    if (!input.rightsChecked) {
      if (input.target.kind === 'folder')
        await this.access.assertCanCreateInFolder(trx, input.userId, input.target.folderId);
      else await this.access.assertCanAddVersion(trx, input.userId, input.target.documentId);
    }

    const uploads = await trx
      .selectFrom('upload')
      .select(['id', 'status', 'filename', 'expires_at'])
      .where('id', 'in', input.uploadIds)
      .where('created_by', '=', input.userId)
      .forUpdate()
      .execute();
    const byId = new Map(uploads.map((u) => [u.id, u]));
    for (const id of input.uploadIds) {
      const u = byId.get(id);
      if (!u) throw new AppError('NOT_FOUND', `Upload ${id} not found`);
      if (u.status === 'pending')
        throw new AppError('UPLOAD_NOT_COMPLETE', `Upload ${id} is not complete`);
      if (u.status === 'consumed')
        throw new AppError('UPLOAD_ALREADY_CONSUMED', `Upload ${id} was already used`);
      if (u.status === 'expired' || u.expires_at.getTime() < Date.now())
        throw new AppError('UPLOAD_EXPIRED', `Upload ${id} expired`);
    }
    const used = await trx
      .selectFrom('ingest_item')
      .select('upload_id')
      .where('upload_id', 'in', input.uploadIds)
      .executeTakeFirst();
    if (used)
      throw new AppError(
        'UPLOAD_ALREADY_CONSUMED',
        `Upload ${used.upload_id} is already part of an ingest job`,
      );

    const jobId = newId();
    const firstStage = PROFILE_STAGES[profile][0]!;
    await trx
      .insertInto('ingest_job')
      .values({
        tenant_id: tenantId,
        id: jobId,
        batch_id: input.batchId ?? null,
        source: input.source,
        profile,
        status: 'queued',
        stage: firstStage,
        created_by: input.userId,
        idempotency_key: input.idempotencyKey ?? null,
        request_hash: input.requestHash ?? null,
        target_folder_id: input.target.kind === 'folder' ? input.target.folderId : null,
        target_document_id: input.target.kind === 'document' ? input.target.documentId : null,
        duplicate_policy: input.duplicatePolicy ?? 'allow',
        comment: input.comment ?? null,
        options: JSON.stringify({ ...(input.ocrLanguage && { ocrLanguage: input.ocrLanguage }), ...(input.manifest && { manifest: input.manifest }), ...(input.link && { link: input.link }) }),
        traceparent: input.traceparent ?? null,
      })
      .execute();
    await trx
      .insertInto('ingest_item')
      .values(
        input.uploadIds.map((uploadId, i) => ({
          tenant_id: tenantId,
          id: newId(),
          job_id: jobId,
          upload_id: uploadId,
          role: i === 0 ? 'primary' : 'attachment',
          order_no: i,
          filename: byId.get(uploadId)!.filename,
        })),
      )
      .execute();
    await this.queue.send(
      STAGE_QUEUES[firstStage],
      { jobId, stage: firstStage },
      {
        tenantId,
        userId: input.userId,
        tx: trx,
        singletonKey: `${jobId}:${firstStage}`,
        ...(input.traceparent && { traceparent: input.traceparent }),
      },
    );
    await this.audit.record(trx, {
      action: 'ingest.created',
      actorId: input.userId,
      resourceType: 'ingest_job',
      resourceId: jobId,
      ...(input.target.kind === 'document' && { documentId: input.target.documentId }),
      details: { profile, source: input.source, uploadIds: input.uploadIds, target: input.target },
    });
    return { job: await this.dto(trx, jobId), created: true };
  }

  /** `GET /ingest/{id}`: the submitter's own jobs, or any job with `ingest.read` (or more); others get 404. */
  async get(id: string): Promise<IngestJob> {
    const isAdmin = await this.holdsAny(INGEST_READ_PERMISSIONS);
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      await this.visibleJob(trx, id, userId, isAdmin);
      return this.dto(trx, id);
    });
  }

  /**
   * `GET /ingest`: newest first, cursor paginated. The caller's own jobs by default ("My uploads");
   * `submittedBy=all` or another user's id needs `ingest.read`, `ingest.admin` or `admin.pipeline`.
   */
  async list(q: ListIngestQuery): Promise<IngestJobPage> {
    const userId = this.ctx.requirePrincipal().userId;
    const wanted = !q.submittedBy || q.submittedBy === 'me' ? userId : q.submittedBy;
    if (wanted !== userId && !(await this.holdsAny(INGEST_READ_PERMISSIONS))) {
      throw new AppError('PERMISSION_REQUIRED', `Listing other users’ ingest jobs needs one of: ${INGEST_READ_PERMISSIONS.join(', ')}`, {
        permission: [...INGEST_READ_PERMISSIONS],
      });
    }
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'invalid cursor');
    return this.db.read(async (trx) => {
      let sel = jobQuery(trx);
      if (wanted !== 'all') sel = sel.where('created_by', '=', wanted);
      if (q.status) sel = sel.where('status', '=', q.status);
      if (q.source) sel = sel.where('source', '=', q.source);
      if (q.batchId) sel = sel.where('batch_id', '=', q.batchId);
      if (cursor) {
        const t = new Date(cursor.t);
        sel = sel.where((eb) =>
          eb.or([
            eb('created_at', '<', t),
            eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)]),
          ]),
        );
      }
      const rows = (
        await sel
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(q.limit + 1)
          .execute()
      ).map(toJobRow);
      const page = rows.slice(0, q.limit);
      const runs = await loadRuns(
        trx,
        page.map((j) => j.id),
      );
      const items = await Promise.all(page.map((j) => loadItems(trx, j.id)));
      const last = page[page.length - 1];
      return {
        items: page.map((j, i) => toIngestJobDto(j, items[i]!, runs.get(j.id) ?? [])),
        nextCursor:
          rows.length > q.limit && last
            ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id })
            : null,
      };
    });
  }

  /**
   * `POST /ingest/{id}/retry` (T2.20): a failed job whose last error is transient goes back to `queued` at
   * `fromStage` (default: the stage that failed). Earlier stages are safe to re-run (scan skips a clean blob,
   * register is idempotent on the job). Idempotency-Key replays are answered by the API's idempotency store.
   */
  async retry(id: string, fromStage?: StageName, opts: { admin?: boolean } = {}): Promise<IngestJob> {
    const isAdmin = await this.holdsAny(INGEST_OPERATE_PERMISSIONS);
    if (opts.admin) await this.assertOperator(isAdmin);
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const job = await this.visibleJob(trx, id, userId, isAdmin, { forUpdate: true });
      const failure = failureOf(job);
      // The admin console may retry any failed job except malware (the operator decides; the attempt budget restarts).
      const retryable = opts.admin ? job.status === 'failed' && failure?.code !== 'MALWARE' : isRetryable(job);
      if (!retryable) {
        throw new AppError(
          'INGEST_NOT_RETRYABLE',
          job.status !== 'failed'
            ? `The job is ${job.status}; only failed jobs can be retried`
            : failure?.code === 'MALWARE'
              ? 'Malware was detected; the file is quarantined and cannot be processed'
              : `The job failed with ${failure?.code ?? 'an error'}, which a retry cannot fix`,
        );
      }
      const stages = PROFILE_STAGES[job.profile];
      const failedStage = (failure?.stage ?? job.stage ?? stages[0]) as StageName;
      const stage = fromStage ?? failedStage;
      if (!stages.includes(stage) || stages.indexOf(stage) > stages.indexOf(failedStage)) {
        throw new AppError(
          'VALIDATION_FAILED',
          `fromStage must be one of ${stages.slice(0, stages.indexOf(failedStage) + 1).join(', ')}`,
        );
      }
      const tenantId = await currentTenant(trx);
      await trx
        .updateTable('ingest_job')
        .set({ status: 'queued', stage, completed_at: null, ...(opts.admin && { attempts: 0 }) })
        .where('id', '=', id)
        .execute();
      // Stage-run rows of the stages being re-run keep their history; the orchestrator numbers new attempts.
      await this.queue.send(
        STAGE_QUEUES[stage],
        { jobId: id, stage },
        {
          tenantId,
          userId: job.createdBy,
          tx: trx,
          singletonKey: `${id}:${stage}:retry:${job.attempts}`,
          ...(job.traceparent && { traceparent: job.traceparent }),
        },
      );
      if (job.batchId) await refreshBatch(trx, this.events, tenantId, job.batchId);
      if (job.documentId) {
        // failed → processing (CORE allows it); for new_version jobs CORE only shows the stage.
        await this.core.requestTransition(trx, {
          ingestJobId: id,
          documentId: job.documentId,
          to: 'processing',
          stage,
        });
      }
      await this.audit.record(trx, {
        action: 'ingest.retried',
        actorId: userId,
        resourceType: 'ingest_job',
        resourceId: id,
        ...(job.documentId && { documentId: job.documentId }),
        details: {
          fromStage: stage,
          failedStage,
          code: failure?.code ?? null,
          submittedBy: job.createdBy,
          ...(opts.admin && { admin: true }),
        },
      });
      return this.dto(trx, id);
    });
  }

  /**
   * `POST /ingest/{id}/cancel` (T2.20): queued, running, review or failed jobs become `cancelled`. A stage still
   * running finishes but its result is dropped (deliveries for terminal jobs are stale). A document registered
   * by a minimal job that had not failed moves to `failed` (reason CANCELLED). Cancelling twice is a no-op.
   */
  async cancel(id: string, opts: { admin?: boolean } = {}): Promise<IngestJob> {
    const isAdmin = await this.holdsAny(INGEST_OPERATE_PERMISSIONS);
    if (opts.admin) await this.assertOperator(isAdmin);
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const job = await this.visibleJob(trx, id, userId, isAdmin, { forUpdate: true });
      if (job.status === 'cancelled') return this.dto(trx, id);
      if (!isCancellable(job))
        throw new AppError('INGEST_NOT_CANCELLABLE', `The job is ${job.status}`);
      await trx
        .updateTable('ingest_job')
        .set({ status: 'cancelled', completed_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (job.documentId && job.status !== 'failed') {
        await this.core.requestTransition(trx, {
          ingestJobId: id,
          documentId: job.documentId,
          to: 'failed',
          ...(job.stage && { stage: job.stage }),
          reason: 'CANCELLED',
        });
      }
      // A job waiting in review takes its review item with it (Phase 9).
      await trx
        .updateTable('review_item')
        .set({ status: 'rejected', decision: JSON.stringify({ reason: 'job cancelled', rejectedBy: userId }), claimed_by: null, lease_until: null, resolved_at: new Date(), row_version: sql<number>`row_version + 1` })
        .where('job_id', '=', id)
        .where('status', 'in', ['open', 'claimed'])
        .execute();
      if (job.batchId) await refreshBatch(trx, this.events, await currentTenant(trx), job.batchId);
      await this.audit.record(trx, {
        action: 'ingest.cancelled',
        actorId: userId,
        resourceType: 'ingest_job',
        resourceId: id,
        ...(job.documentId && { documentId: job.documentId }),
        details: { status: job.status, stage: job.stage, submittedBy: job.createdBy },
      });
      return this.dto(trx, id);
    });
  }

  private async assertOperator(isOperator?: boolean): Promise<void> {
    if (isOperator ?? (await this.holdsAny(INGEST_OPERATE_PERMISSIONS))) return;
    throw new AppError('PERMISSION_REQUIRED', `Needs one of: ${INGEST_OPERATE_PERMISSIONS.join(', ')}`, {
      permission: [...INGEST_OPERATE_PERMISSIONS],
    });
  }

  /** `GET /admin/jobs` (T8.23): every user's jobs of the tenant, filterable by status, stage, submitter and failure code. */
  async adminList(q: AdminJobsQuery): Promise<IngestJobPage> {
    await this.assertOperator();
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'invalid cursor');
    return this.db.read(async (trx) => {
      let sel = jobQuery(trx);
      if (q.status) sel = sel.where('status', '=', q.status);
      if (q.stage) sel = sel.where('stage', '=', q.stage);
      if (q.submittedBy) sel = sel.where('created_by', '=', q.submittedBy);
      if (q.code) {
        sel = sel
          .where('status', '=', 'failed')
          .where(sql<boolean>`errors -> -1 ->> 'code' = ${q.code}`);
      }
      if (cursor) {
        const t = new Date(cursor.t);
        sel = sel.where((eb) =>
          eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]),
        );
      }
      const rows = (
        await sel.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.limit + 1).execute()
      ).map(toJobRow);
      const page = rows.slice(0, q.limit);
      const runs = await loadRuns(trx, page.map((j) => j.id));
      const items = await Promise.all(page.map((j) => loadItems(trx, j.id)));
      const last = page[page.length - 1];
      return {
        items: page.map((j, i) => toIngestJobDto(j, items[i]!, runs.get(j.id) ?? [])),
        nextCursor:
          rows.length > q.limit && last ? encodeCursor({ t: last.createdAt.toISOString(), id: last.id }) : null,
      };
    });
  }

  /** `POST /admin/jobs/retry`: retries each failed job (one transaction per job); invalid ones are reported, not fatal. */
  async adminBulkRetry(ids: string[], fromStage?: StageName): Promise<BulkRetryResult> {
    await this.assertOperator();
    const retried: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      try {
        await this.retry(id, fromStage, { admin: true });
        retried.push(id);
      } catch (e) {
        if (e instanceof AppError) skipped.push({ id, reason: e.message });
        else throw e;
      }
    }
    return { retried, skipped };
  }

  /** `GET /admin/pipeline/stats`: counts by status and stage, failures by code, throughput, stage durations, OCR pages. */
  async adminStats(): Promise<PipelineStats> {
    await this.assertOperator();
    return this.db.read(async (trx) => {
      const [status, stage, codes, flow, oldest, durations, ocr] = await Promise.all([
        sql<{ status: string; n: string }>`select status, count(*)::text as n from ingest_job group by status`.execute(trx),
        sql<{ stage: string; status: string; n: string }>`
          select stage, status, count(*)::text as n from ingest_job
          where stage is not null and status in ('queued', 'running', 'failed') group by stage, status`.execute(trx),
        sql<{ code: string; n: string }>`
          select errors -> -1 ->> 'code' as code, count(*)::text as n from ingest_job
          where status = 'failed' group by 1`.execute(trx),
        sql<{ completed: string; failed: string }>`
          select count(*) filter (where status = 'completed' and completed_at > now() - interval '1 hour')::text as completed,
                 count(*) filter (where status = 'failed' and completed_at > now() - interval '24 hours')::text as failed
          from ingest_job where completed_at > now() - interval '24 hours'`.execute(trx),
        sql<{ t: Date | null }>`select min(created_at) as t from ingest_job where status = 'queued'`.execute(trx),
        sql<{ stage: string; secs: number }>`
          select stage, avg(greatest(0, extract(epoch from finished_at - started_at)))::float8 as secs from ingest_stage_run -- clamped at 0: start and finish come from different process clocks
          where status = 'done' and finished_at > now() - interval '24 hours' group by stage`.execute(trx),
        sql<{ n: string }>`
          select count(*)::text as n from rendition
          where kind = 'ocr_words' and produced_by = 'imaging/ocr' and created_at >= date_trunc('month', now())`.execute(trx),
      ]);
      const byStatus = Object.fromEntries(
        IngestJobStatus.options.map((s) => [s, Number(status.rows.find((r) => r.status === s)?.n ?? 0)]),
      ) as PipelineStats['byStatus'];
      const secs = new Map(durations.rows.map((r) => [r.stage, r.secs]));
      const count = (st: StageName, s: string) =>
        Number(stage.rows.find((r) => r.stage === st && r.status === s)?.n ?? 0);
      return {
        byStatus,
        byStage: StageName.options.map((st) => ({
          stage: st,
          queued: count(st, 'queued'),
          running: count(st, 'running'),
          failed: count(st, 'failed'),
          avgSeconds24h: secs.has(st) ? Math.round(secs.get(st)! * 1000) / 1000 : null,
        })),
        failedByCode: codes.rows.map((r) => ({ code: r.code ?? 'UNKNOWN', count: Number(r.n) })),
        completedLastHour: Number(flow.rows[0]?.completed ?? 0),
        failedLast24h: Number(flow.rows[0]?.failed ?? 0),
        oldestQueuedAt: oldest.rows[0]?.t ? oldest.rows[0].t.toISOString() : null,
        ocrPagesThisMonth: Number(ocr.rows[0]?.n ?? 0),
        generatedAt: new Date().toISOString(),
      };
    });
  }

  /** CORE's authorization v1 (through `PipeAccessPort.hasPermission`): the caller holds one of `permissions`. */
  private async holdsAny(permissions: readonly string[]): Promise<boolean> {
    const principal = this.ctx.requirePrincipal();
    for (const p of permissions) if (await this.access.hasPermission(principal, p)) return true;
    return false;
  }

  /** The job if the caller submitted it or is an ingest admin; 404 otherwise (no existence oracle). */
  private async visibleJob(
    trx: Tx,
    id: string,
    userId: string,
    isAdmin: boolean,
    opts: { forUpdate?: boolean } = {},
  ): Promise<IngestJobRow> {
    const job = await loadJob(trx, id, opts);
    if (!job || (job.createdBy !== userId && !isAdmin))
      throw new AppError('NOT_FOUND', 'Ingest job not found');
    return job;
  }

  private async dto(trx: Tx, id: string): Promise<IngestJob> {
    const job = await loadJob(trx, id);
    if (!job) throw new AppError('NOT_FOUND', 'Ingest job not found');
    const [items, runs] = await Promise.all([loadItems(trx, id), loadRuns(trx, [id])]);
    return toIngestJobDto(job, items, runs.get(id) ?? []);
  }
}

async function currentTenant(trx: Tx): Promise<string> {
  const { rows } = await sql<{ t: string | null }>`select app_current_tenant() as t`.execute(trx);
  const t = rows[0]?.t;
  if (!t) throw new AppError('INTERNAL', 'no tenant in the transaction');
  return t;
}
