import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  PROFILE_STAGES,
  decodeCursor,
  encodeCursor,
  newId,
  type CreateIngestRequest,
  type DuplicatePolicy,
  type IngestJob,
  type IngestJobPage,
  type IngestProfile,
  type IngestSource,
  type ListIngestQuery,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { RequestContext } from '../context/request-context.js';
import {
  PIPE_ACCESS_PORT,
  PIPE_AUDIT_PORT,
  type PipeAccessPort,
  type PipeAuditPort,
} from '../content/ports.js';
import { UploadsService, requestHash } from '../content/uploads.service.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { STAGE_QUEUES } from '../pipeline/queues.js';
import { jobQuery, loadItems, loadJob, loadRuns, toIngestJobDto, toJobRow } from './ingest-jobs.js';

/** What every entry point (API, check-in, later pollers) passes to create a job. */
export interface CreateIngestJobInput {
  userId: string;
  source: IngestSource;
  uploadIds: string[];
  target: { kind: 'folder'; folderId: string } | { kind: 'document'; documentId: string };
  profile?: IngestProfile;
  duplicatePolicy?: DuplicatePolicy;
  comment?: string;
  idempotencyKey?: string;
  requestHash?: string;
  traceparent?: string;
  /** The caller already checked rights on the target in this transaction (CORE check-in). */
  rightsChecked?: boolean;
}

/** Profiles whose stages exist in this phase (D-04: `full`/`eform` need the B3 stages). */
const SUPPORTED_PROFILES: readonly IngestProfile[] = ['minimal', 'new_version'];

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
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    private readonly uploads: UploadsService,
  ) {}

  /**
   * `POST /ingest` as multipart/form-data (one small file, < DIRECT_INGEST_MAX_BYTES): stores the file as a
   * `direct` upload and creates the job in one transaction. Replays return the first job without storing again.
   */
  async createDirect(
    file: { filename: string; contentType: string; data: Uint8Array },
    fields: { targetFolderId: string; comment?: string | undefined },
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

    const profile = input.profile ?? (input.target.kind === 'folder' ? 'minimal' : 'new_version');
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

  /** `GET /ingest/{id}`: the submitter's own jobs (admins in Phase 2); others get 404. */
  async get(id: string): Promise<IngestJob> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const job = await loadJob(trx, id);
      if (!job || job.createdBy !== userId) throw new AppError('NOT_FOUND', 'Ingest job not found');
      return this.dto(trx, id);
    });
  }

  /** `GET /ingest`: newest first, cursor paginated. Phase 1 lists the caller's own jobs only. */
  async list(q: ListIngestQuery): Promise<IngestJobPage> {
    const userId = this.ctx.requirePrincipal().userId;
    if (q.submittedBy && q.submittedBy !== 'me' && q.submittedBy !== userId) {
      throw new AppError(
        'FORBIDDEN',
        'Listing other users’ ingest jobs needs the admin API (Phase 2)',
      );
    }
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'invalid cursor');
    return this.db.read(async (trx) => {
      let sel = jobQuery(trx).where('created_by', '=', userId);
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
