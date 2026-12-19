/**
 * Bulk import and capture sources (Phase 10, PIPE).
 *
 *   POST /api/v1/ingest/batches            multipart: `manifest` (CSV) + `archive` (ZIP) or `s3Prefix`, `dryRun`, `name`; Idempotency-Key
 *        -> 200 BatchSubmitResult (dryRun) | 202 BatchSubmitResult (batch created) | 400 VALIDATION_FAILED (errors[] per row) | 422 QUOTA_EXCEEDED
 *   GET  /api/v1/ingest/batches            -> 200 IngestBatchPage (own batches; ingest admins see all)
 *   GET  /api/v1/ingest/batches/{id}       -> 200 IngestBatch (counts by state)
 *   GET  /api/v1/ingest/batches/{id}/rows  ?state= -> 200 BatchRowPage (per-row state and error)
 *   /api/v1/capture-sources                CRUD, permission `admin.pipeline` (or `ingest.admin`)
 *   POST /api/v1/capture-sources/{id}/poll -> 202 (poll now)
 *   GET  /api/v1/admin/maintenance         GC / scrub runs of the tenant; POST /admin/maintenance/{kind}/run
 *   SSE  batch.updated                     {batchId, status}
 */
import { z } from 'zod';
import { IngestJobStatus } from './ingest.js';

const Uuid = z.string().uuid();
const iso = z.string().datetime();

// ---------------------------------------------------------------------------------------------- bulk batches

export const BatchStatus = z.enum(['open', 'running', 'completed', 'failed', 'cancelled']).meta({ id: 'BatchStatus' });
export type BatchStatus = z.infer<typeof BatchStatus>;

export const BatchSourceKind = z.enum(['zip', 's3_prefix']).meta({ id: 'BatchSourceKind' });

/** Rows by job state (one job per row). `total` is the number of manifest rows. */
export const BatchCounts = z
  .object({
    total: z.number().int().min(0),
    queued: z.number().int().min(0),
    running: z.number().int().min(0),
    review: z.number().int().min(0),
    completed: z.number().int().min(0),
    failed: z.number().int().min(0),
    cancelled: z.number().int().min(0),
  })
  .meta({ id: 'BatchCounts' });
export type BatchCounts = z.infer<typeof BatchCounts>;

export const IngestBatch = z
  .object({
    id: Uuid,
    name: z.string().nullable(),
    status: BatchStatus,
    sourceKind: BatchSourceKind,
    counts: BatchCounts,
    submittedBy: Uuid,
    createdAt: iso,
    updatedAt: iso,
  })
  .meta({ id: 'IngestBatch' });
export type IngestBatch = z.infer<typeof IngestBatch>;

export const IngestBatchPage = z.object({ items: z.array(IngestBatch), nextCursor: z.string().nullable() }).meta({ id: 'IngestBatchPage' });
export type IngestBatchPage = z.infer<typeof IngestBatchPage>;

export const BatchIdParam = z.object({ id: Uuid });
export const ListBatchesQuery = z.object({
  /** Default `me`; `all` needs ingest.read, ingest.admin or admin.pipeline. */
  submittedBy: z.union([z.literal('me'), z.literal('all')]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListBatchesQuery = z.infer<typeof ListBatchesQuery>;

/** A problem with one manifest row. `line` is the line of the CSV file (the header is line 1). */
export const ManifestRowError = z
  .object({
    line: z.number().int().min(1),
    /** Column the problem belongs to, when there is one (`file`, `folder`, `template`, a field key). */
    field: z.string().optional(),
    message: z.string(),
    /** `row 57: unknown template 'Invoce'` */
    text: z.string(),
  })
  .meta({ id: 'ManifestRowError' });
export type ManifestRowError = z.infer<typeof ManifestRowError>;

export const BatchSubmitResult = z
  .object({
    dryRun: z.boolean(),
    /** No row has an error (a dry run validated everything; a real run created the batch). */
    ok: z.boolean(),
    rowCount: z.number().int().min(0),
    errors: z.array(ManifestRowError),
    batch: IngestBatch.nullable(),
  })
  .meta({ id: 'BatchSubmitResult' });
export type BatchSubmitResult = z.infer<typeof BatchSubmitResult>;

/** Text fields of the multipart request (the files are `manifest` and `archive`). */
export const CreateBatchFormFields = z.object({
  dryRun: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .transform((v) => v === true || v === 'true' || v === '1')
    .default(false),
  /** Instead of an `archive`: files under `tenants/<tenant>/inbox/<s3Prefix>` of the staging volume. */
  s3Prefix: z.string().trim().min(1).max(500).optional(),
  name: z.string().trim().min(1).max(200).optional(),
});
export type CreateBatchFormFields = z.infer<typeof CreateBatchFormFields>;

export const BatchRowsQuery = z.object({
  state: IngestJobStatus.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(512).optional(),
});
export type BatchRowsQuery = z.infer<typeof BatchRowsQuery>;

export const BatchRow = z
  .object({
    lineNo: z.number().int().min(2),
    filePath: z.string(),
    folderPath: z.string(),
    templateKey: z.string().nullable(),
    values: z.record(z.string(), z.unknown()),
    jobId: Uuid.nullable(),
    state: IngestJobStatus,
    documentId: Uuid.nullable(),
    error: z.object({ code: z.string(), message: z.string(), stage: z.string().nullable() }).nullable(),
  })
  .meta({ id: 'BatchRow' });
export type BatchRow = z.infer<typeof BatchRow>;
export const BatchRowPage = z.object({ items: z.array(BatchRow), nextCursor: z.string().nullable() }).meta({ id: 'BatchRowPage' });
export type BatchRowPage = z.infer<typeof BatchRowPage>;

/** Manifest columns that are not metadata values (case-insensitive; `filePath` style aliases accepted). */
export const MANIFEST_FIXED_COLUMNS = ['file', 'folder', 'template'] as const;

// ---------------------------------------------------------------------------------------------- capture sources

export const CaptureSourceKind = z.enum(['s3_prefix', 'directory', 'imap', 'graph']).meta({ id: 'CaptureSourceKind' });
export type CaptureSourceKind = z.infer<typeof CaptureSourceKind>;

/** Default text of the barcode that separates documents in a scanned batch. */
export const DEFAULT_SEPARATOR_BARCODE = 'DMS-SEPARATOR';

const SeparatorField = z.string().trim().min(1).max(100).optional();
const RelPath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === ''), 'a relative path without ".." or empty segments');

export const DirectoryConfig = z.object({ kind: z.literal('directory'), path: RelPath, separatorBarcode: SeparatorField });
export const S3PrefixConfig = z.object({ kind: z.literal('s3_prefix'), prefix: RelPath, separatorBarcode: SeparatorField });
export const ImapConfig = z.object({
  kind: z.literal('imap'),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  username: z.string().trim().min(1).max(200),
  mailbox: z.string().trim().min(1).max(200).default('INBOX'),
});
export const GraphConfig = z.object({
  kind: z.literal('graph'),
  /** Entra tenant id (token endpoint). */
  azureTenantId: z.string().trim().min(1).max(100),
  clientId: z.string().trim().min(1).max(100),
  /** Mailbox to read (user principal name or id). */
  mailbox: z.string().trim().min(1).max(320),
  folder: z.string().trim().min(1).max(100).default('inbox'),
  /** Override for tests and sovereign clouds. */
  baseUrl: z.string().url().optional(),
  tokenUrl: z.string().url().optional(),
});
export const CaptureSourceConfig = z.discriminatedUnion('kind', [DirectoryConfig, S3PrefixConfig, ImapConfig, GraphConfig]).meta({ id: 'CaptureSourceConfig' });
export type CaptureSourceConfig = z.infer<typeof CaptureSourceConfig>;

export const CaptureCounts = z.object({ ingested: z.number().int().min(0), skipped: z.number().int().min(0), failed: z.number().int().min(0) }).meta({ id: 'CaptureCounts' });

export const CaptureSource = z
  .object({
    id: Uuid,
    name: z.string(),
    kind: CaptureSourceKind,
    config: CaptureSourceConfig,
    /** A secret is stored (IMAP password, Graph client secret). It is never returned. */
    hasSecret: z.boolean(),
    targetFolderId: Uuid,
    runAsUserId: Uuid,
    enabled: z.boolean(),
    pollSeconds: z.number().int(),
    lastPollAt: iso.nullable(),
    lastStatus: z.enum(['ok', 'error']).nullable(),
    lastError: z.string().nullable(),
    counts: CaptureCounts,
    createdAt: iso,
    updatedAt: iso,
  })
  .meta({ id: 'CaptureSource' });
export type CaptureSource = z.infer<typeof CaptureSource>;
export const CaptureSourceList = z.object({ items: z.array(CaptureSource) }).meta({ id: 'CaptureSourceList' });

export const CreateCaptureSource = z
  .object({
    name: z.string().trim().min(1).max(100),
    config: CaptureSourceConfig,
    /** IMAP password / Graph client secret. Required for imap and graph. */
    secret: z.string().min(1).max(2000).optional(),
    targetFolderId: Uuid,
    /** Documents are created as this user; default: the caller. */
    runAsUserId: Uuid.optional(),
    enabled: z.boolean().default(true),
    pollSeconds: z.number().int().min(5).max(86400).default(10),
  })
  .meta({ id: 'CreateCaptureSource' });
export type CreateCaptureSource = z.infer<typeof CreateCaptureSource>;

/** `kind` cannot change; `config` replaces the whole config of the same kind; `secret: null` removes the stored secret. */
export const UpdateCaptureSource = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    config: CaptureSourceConfig.optional(),
    secret: z.string().min(1).max(2000).nullable().optional(),
    targetFolderId: Uuid.optional(),
    runAsUserId: Uuid.optional(),
    enabled: z.boolean().optional(),
    pollSeconds: z.number().int().min(5).max(86400).optional(),
  })
  .meta({ id: 'UpdateCaptureSource' });
export type UpdateCaptureSource = z.infer<typeof UpdateCaptureSource>;
export const CaptureSourceIdParam = z.object({ id: Uuid });

// ---------------------------------------------------------------------------------------------- GC and scrub

export const MaintenanceKind = z.enum(['gc', 'scrub']).meta({ id: 'MaintenanceKind' });
export type MaintenanceKind = z.infer<typeof MaintenanceKind>;
export const MaintenanceRun = z
  .object({
    id: Uuid,
    kind: MaintenanceKind,
    status: z.enum(['running', 'ok', 'error']),
    /** gc: `{candidates, deleted, bytes, graceHours}`; scrub: `{sampled, verified, mismatches[{sha256, actual}], missing[sha256]}` */
    stats: z.record(z.string(), z.unknown()),
    error: z.string().nullable(),
    startedAt: iso,
    finishedAt: iso.nullable(),
  })
  .meta({ id: 'MaintenanceRun' });
export type MaintenanceRun = z.infer<typeof MaintenanceRun>;
export const MaintenanceRunList = z.object({ items: z.array(MaintenanceRun) }).meta({ id: 'MaintenanceRunList' });
export const MaintenanceKindParam = z.object({ kind: MaintenanceKind });

/** `GET /platform/v1/maintenance`: the last run of each kind per tenant. */
export const PlatformMaintenanceList = z
  .object({
    items: z.array(
      z.object({
        tenantId: Uuid,
        slug: z.string(),
        gc: MaintenanceRun.nullable(),
        scrub: MaintenanceRun.nullable(),
      }),
    ),
  })
  .meta({ id: 'PlatformMaintenanceList' });

// ---------------------------------------------------------------------------------------------- volume stats

export const VolumeTenantStats = z.object({ tenantId: Uuid, slug: z.string(), usedBytes: z.number().min(0), objectCount: z.number().int().min(0) });
export const VolumeStats = z
  .object({
    volumeId: Uuid,
    name: z.string(),
    role: z.enum(['primary', 'staging', 'derived', 'quarantine', 'archive']),
    bucket: z.string(),
    status: z.enum(['active', 'read_only', 'draining', 'retired']),
    isDefault: z.boolean(),
    capacityBytes: z.number().min(0).nullable(),
    usedBytes: z.number().min(0),
    objectCount: z.number().int().min(0),
    /** usedBytes / capacityBytes, null without a capacity. */
    fillRatio: z.number().min(0).nullable(),
    tenants: z.array(VolumeTenantStats),
  })
  .meta({ id: 'VolumeStats' });
export const VolumeStatsList = z
  .object({
    items: z.array(VolumeStats),
    totals: z.object({ usedBytes: z.number().min(0), objectCount: z.number().int().min(0) }),
    generatedAt: iso,
  })
  .meta({ id: 'VolumeStatsList' });
export type VolumeStatsList = z.infer<typeof VolumeStatsList>;
