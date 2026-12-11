/**
 * Ingest (Capture context, PIPE). Phase 1 contract stubs (T0.24; D-03, D-04, D-06, D-13).
 *
 *   POST /api/v1/ingest            Idempotency-Key required -> 202 IngestJob + Location: /api/v1/ingest/{id}
 *        JSON CreateIngestRequest, or multipart/form-data (< 20 MB): `file` + CreateIngestFormFields
 *   GET  /api/v1/ingest/{id}       -> 200 IngestJob (submitter, or `ingest.read`|`ingest.admin`|`admin.pipeline`; else 404)
 *   GET  /api/v1/ingest            ListIngestQuery -> 200 IngestJobPage (own jobs; `submittedBy=all|<id>` needs ingest.read|ingest.admin|admin.pipeline)
 *   POST /api/v1/ingest/{id}/retry ?fromStage=  Idempotency-Key -> 202 IngestJob (T2.20; only when `retryable`)
 *   POST /api/v1/ingest/{id}/cancel            -> 200 IngestJob (T2.20; queued, running, review or failed)
 *
 * Check-in (`POST /documents/{id}/checkin`, CORE) creates the same job with profile `new_version`.
 */
import { z } from 'zod';

/** Files per request (Q-12 batch cap). */
export const MAX_UPLOADS_PER_INGEST = 500;
/** Direct multipart POST /ingest limit (D-13). */
export const DIRECT_INGEST_MAX_BYTES = 20 * 1024 * 1024;

/** D-04 canonical stage names, in pipeline order. */
export const StageName = z.enum([
  'scan',
  'register',
  'normalize',
  'cleanup',
  'ocr',
  'classify',
  'extract',
  'validate',
  'file',
]);
export type StageName = z.infer<typeof StageName>;

/** D-04 job profiles. */
export const IngestProfile = z.enum(['minimal', 'full', 'new_version', 'eform']);
export type IngestProfile = z.infer<typeof IngestProfile>;

export const PROFILE_STAGES: Record<IngestProfile, readonly StageName[]> = {
  minimal: ['scan', 'register', 'normalize', 'file'],
  full: [
    'scan',
    'register',
    'normalize',
    'cleanup',
    'ocr',
    'classify',
    'extract',
    'validate',
    'file',
  ],
  new_version: ['scan', 'register', 'normalize', 'cleanup', 'ocr', 'file'],
  eform: ['scan', 'register', 'normalize', 'extract', 'validate', 'file'],
};

/** D-06 job status. */
export const IngestJobStatus = z.enum([
  'queued',
  'running',
  'review',
  'completed',
  'failed',
  'cancelled',
]);
export type IngestJobStatus = z.infer<typeof IngestJobStatus>;

export const IngestSource = z.enum([
  'upload',
  'checkin',
  'scan',
  'email',
  'form',
  'bulk',
  'api',
  'mobile',
]);
export type IngestSource = z.infer<typeof IngestSource>;

export const StageRunStatus = z.enum(['pending', 'running', 'done', 'skipped', 'failed']);
export type StageRunStatus = z.infer<typeof StageRunStatus>;

/** D-06 duplicate policy: allow (default, B1), link, reject. */
export const DuplicatePolicy = z.enum(['allow', 'link', 'reject']);
export type DuplicatePolicy = z.infer<typeof DuplicatePolicy>;

/** Stable failure codes on jobs and stage runs (problem+json `code` on the API side). */
export const IngestErrorCode = z.enum([
  'MALWARE',
  'UNSUPPORTED_TYPE',
  'FILE_TOO_LARGE',
  'QUOTA_EXCEEDED',
  'SIZE_MISMATCH',
  'CHECKSUM_MISMATCH',
  'CORRUPT_FILE',
  'DUPLICATE',
  'UPLOAD_NOT_FOUND',
  'TARGET_NOT_FOUND',
  'DOCUMENT_LOCKED',
  'STAGE_TIMEOUT',
  'MAX_ATTEMPTS',
  'INTERNAL',
]);
export type IngestErrorCode = z.infer<typeof IngestErrorCode>;

const Uuid = z.string().uuid();

/** System permission (D-16) that lets a user see, retry and cancel everyone's ingest jobs (T2.20). */
export const INGEST_ADMIN_PERMISSION = 'admin.pipeline';
/** Any of these lets a user see everyone's ingest jobs (`GET /ingest?submittedBy=all`, `GET /ingest/{id}`). */
export const INGEST_READ_PERMISSIONS = ['ingest.read', 'ingest.admin', INGEST_ADMIN_PERMISSION] as const;
/** Any of these lets a user retry and cancel everyone's ingest jobs. */
export const INGEST_OPERATE_PERMISSIONS = ['ingest.admin', INGEST_ADMIN_PERMISSION] as const;

/** Failure codes that a manual retry can fix (transient faults); everything else is final. MALWARE never is. */
export const MANUALLY_RETRYABLE_CODES: readonly IngestErrorCode[] = ['INTERNAL', 'STAGE_TIMEOUT'];

/** Exactly one of `targetFolderId` (new document) or `targetDocumentId` (new version). */
export const CreateIngestRequest = z
  .object({
    uploadIds: z.array(Uuid).min(1).max(MAX_UPLOADS_PER_INGEST),
    targetFolderId: Uuid.optional(),
    targetDocumentId: Uuid.optional(),
    /** Version comment (check-in) or first-version comment. */
    comment: z.string().max(2000).optional(),
    /** Defaults: `minimal` in Phase 1; `new_version` when targetDocumentId is set. */
    profile: IngestProfile.optional(),
    duplicatePolicy: DuplicatePolicy.optional(),
  })
  .strict()
  .refine((r) => (r.targetFolderId === undefined) !== (r.targetDocumentId === undefined), {
    message: 'exactly one of targetFolderId or targetDocumentId is required',
    path: ['targetFolderId'],
  })
  .meta({ id: 'CreateIngestRequest' });
export type CreateIngestRequest = z.infer<typeof CreateIngestRequest>;

/** Text fields of the multipart/form-data variant (the file part is named `file`). */
export const CreateIngestFormFields = z
  .object({
    targetFolderId: Uuid,
    comment: z.string().max(2000).optional(),
  })
  .strict();
export type CreateIngestFormFields = z.infer<typeof CreateIngestFormFields>;

export const IngestError = z.object({
  stage: StageName.nullable(),
  code: IngestErrorCode,
  message: z.string(),
  attempt: z.number().int().min(1),
  retryable: z.boolean(),
  at: z.string().datetime(),
});
export type IngestError = z.infer<typeof IngestError>;

export const StageRun = z.object({
  stage: StageName,
  attempt: z.number().int().min(1),
  status: StageRunStatus,
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  error: IngestError.nullable(),
});
export type StageRun = z.infer<typeof StageRun>;

export const IngestItem = z.object({
  uploadId: Uuid,
  role: z.enum(['primary', 'attachment', 'email_body', 'form_data']),
  orderNo: z.number().int().min(0),
  filename: z.string(),
  /** Set by `scan`. */
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  mimeType: z.string().nullable(),
});
export type IngestItem = z.infer<typeof IngestItem>;

/** Why a failed job failed (the last entry of `errors`), shaped for the "My uploads" list (T2.43). */
export const IngestFailure = z
  .object({
    code: IngestErrorCode,
    /** Technical reason (scanner signature, sidecar message); the UI shows its own text per `code`. */
    message: z.string(),
    stage: StageName.nullable(),
    at: z.string().datetime(),
  })
  .meta({ id: 'IngestFailure' });
export type IngestFailure = z.infer<typeof IngestFailure>;

export const IngestJob = z
  .object({
    id: Uuid,
    status: IngestJobStatus,
    /** File name of the primary item (what "My uploads" shows). */
    filename: z.string(),
    profile: IngestProfile,
    source: IngestSource,
    /** Current (or last) stage; null before the first stage starts. */
    stage: StageName.nullable(),
    /** Stages of the profile, in order: drives the UI progress timeline. */
    stages: z.array(StageName),
    targetFolderId: Uuid.nullable(),
    targetDocumentId: Uuid.nullable(),
    /** Set by `register`. */
    documentId: Uuid.nullable(),
    versionNo: z.number().int().min(1).nullable(),
    submittedBy: Uuid,
    items: z.array(IngestItem),
    runs: z.array(StageRun),
    errors: z.array(IngestError),
    result: z
      .object({
        duplicateOf: Uuid.optional(),
      })
      .nullable(),
    /** Set when `status` is `failed`: the last error. Malware is `code: MALWARE` (file quarantined). */
    failure: IngestFailure.nullable(),
    /** `POST /ingest/{id}/retry` is accepted (failed, transient code, attempt budget left). */
    retryable: z.boolean(),
    /** `POST /ingest/{id}/cancel` is accepted (queued, running, review or failed). */
    cancellable: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    /** When the job reached completed, failed or cancelled. */
    completedAt: z.string().datetime().nullable(),
  })
  .meta({ id: 'IngestJob' });
export type IngestJob = z.infer<typeof IngestJob>;

export const IngestJobIdParam = z.object({ id: Uuid });

export const ListIngestQuery = z.object({
  /** Default `me`. `all` or another user's id needs `ingest.read`, `ingest.admin` or `admin.pipeline` (403 PERMISSION_REQUIRED otherwise). */
  submittedBy: z.union([z.literal('me'), z.literal('all'), Uuid]).optional(),
  status: IngestJobStatus.optional(),
  source: IngestSource.optional(),
  batchId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListIngestQuery = z.infer<typeof ListIngestQuery>;

/** Cursor page (CONC §4). Replace with the shared pagination helper from T0.07 when wiring. */
export const IngestJobPage = z
  .object({
    items: z.array(IngestJob),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'IngestJobPage' });
export type IngestJobPage = z.infer<typeof IngestJobPage>;

/** `fromStage` defaults to the stage that failed; it must be in the job's profile and not after that stage. */
export const RetryIngestQuery = z.object({
  fromStage: StageName.optional(),
});
export type RetryIngestQuery = z.infer<typeof RetryIngestQuery>;
