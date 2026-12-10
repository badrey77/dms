import {
  PROFILE_STAGES,
  type IngestError,
  type IngestJob,
  type IngestProfile,
  type IngestSource,
  type IngestJobStatus,
  type StageName,
  type StageRunStatus,
} from '@dms/contracts';
import type { Tx } from '@dms/db';

/** An ingest_job row as the pipeline uses it. */
export interface IngestJobRow {
  id: string;
  source: IngestSource;
  profile: IngestProfile;
  status: IngestJobStatus;
  stage: StageName | null;
  createdBy: string;
  targetFolderId: string | null;
  targetDocumentId: string | null;
  duplicatePolicy: string;
  comment: string | null;
  documentId: string | null;
  versionId: string | null;
  versionNo: number | null;
  attempts: number;
  errors: IngestError[];
  result: Record<string, unknown> | null;
  traceparent: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IngestItemRow {
  id: string;
  uploadId: string;
  role: 'primary' | 'attachment' | 'email_body' | 'form_data';
  orderNo: number;
  filename: string;
  sha256: string | null;
  mime: string | null;
  sizeBytes: number | null;
}

export interface StageRunRow {
  stage: StageName;
  attempt: number;
  status: StageRunStatus;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: IngestError | null;
  output: unknown;
}

const JOB_COLUMNS = [
  'id',
  'source',
  'profile',
  'status',
  'stage',
  'created_by',
  'target_folder_id',
  'target_document_id',
  'duplicate_policy',
  'comment',
  'document_id',
  'version_id',
  'version_no',
  'attempts',
  'errors',
  'result',
  'traceparent',
  'created_at',
  'updated_at',
] as const;

export function jobQuery(trx: Tx) {
  return trx.selectFrom('ingest_job').select(JOB_COLUMNS);
}

type JobSelect = Awaited<ReturnType<ReturnType<typeof jobQuery>['executeTakeFirstOrThrow']>>;

export function toJobRow(r: JobSelect): IngestJobRow {
  return {
    id: r.id,
    source: r.source as IngestSource,
    profile: r.profile as IngestProfile,
    status: r.status as IngestJobStatus,
    stage: r.stage as StageName | null,
    createdBy: r.created_by,
    targetFolderId: r.target_folder_id,
    targetDocumentId: r.target_document_id,
    duplicatePolicy: r.duplicate_policy,
    comment: r.comment,
    documentId: r.document_id,
    versionId: r.version_id,
    versionNo: r.version_no,
    attempts: r.attempts,
    errors: (r.errors ?? []) as unknown as IngestError[],
    result: (r.result ?? null) as Record<string, unknown> | null,
    traceparent: r.traceparent,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function loadJob(
  trx: Tx,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<IngestJobRow | undefined> {
  let q = jobQuery(trx).where('id', '=', id);
  if (opts.forUpdate) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r && toJobRow(r);
}

export async function loadItems(trx: Tx, jobId: string): Promise<IngestItemRow[]> {
  const rows = await trx
    .selectFrom('ingest_item')
    .selectAll()
    .where('job_id', '=', jobId)
    .orderBy('order_no')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    uploadId: r.upload_id,
    role: r.role as IngestItemRow['role'],
    orderNo: r.order_no,
    filename: r.filename,
    sha256: r.sha256,
    mime: r.mime,
    sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
  }));
}

export async function loadRuns(trx: Tx, jobIds: string[]): Promise<Map<string, StageRunRow[]>> {
  const out = new Map<string, StageRunRow[]>();
  if (jobIds.length === 0) return out;
  const rows = await trx
    .selectFrom('ingest_stage_run')
    .selectAll()
    .where('job_id', 'in', jobIds)
    .orderBy('started_at')
    .orderBy('attempt')
    .execute();
  for (const r of rows) {
    const list = out.get(r.job_id) ?? [];
    list.push({
      stage: r.stage as StageName,
      attempt: r.attempt,
      status: r.status as StageRunStatus,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      error: (r.error ?? null) as IngestError | null,
      output: r.output,
    });
    out.set(r.job_id, list);
  }
  return out;
}

/** Wire shape of `GET /ingest/{id}` (stage timeline included). */
export function toIngestJobDto(
  job: IngestJobRow,
  items: IngestItemRow[],
  runs: StageRunRow[],
): IngestJob {
  return {
    id: job.id,
    status: job.status,
    profile: job.profile,
    source: job.source,
    stage: job.stage,
    stages: [...PROFILE_STAGES[job.profile]],
    targetFolderId: job.targetFolderId,
    targetDocumentId: job.targetDocumentId,
    documentId: job.documentId,
    versionNo: job.versionNo,
    submittedBy: job.createdBy,
    items: items.map((i) => ({
      uploadId: i.uploadId,
      role: i.role,
      orderNo: i.orderNo,
      filename: i.filename,
      sha256: i.sha256,
      mimeType: i.mime,
    })),
    runs: runs.map((r) => ({
      stage: r.stage,
      attempt: r.attempt,
      status: r.status,
      startedAt: r.startedAt?.toISOString() ?? null,
      finishedAt: r.finishedAt?.toISOString() ?? null,
      error: r.error,
    })),
    errors: job.errors,
    result:
      job.result && typeof job.result.duplicateOf === 'string'
        ? { duplicateOf: job.result.duplicateOf }
        : job.result
          ? {}
          : null,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}
