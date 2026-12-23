/**
 * Disposition (Phase 15, T15.01-T15.03). See docs/planning/phase15-interfaces.md.
 *
 *   GET  /retention/due                       documents past their disposition date, held ones flagged (records.manage)
 *   POST /retention/sweep                     dry run or real sweep of the due set, with the per-run cap (records.manage)
 *   GET|POST /dispositions                    batches (list: records.manage; create: records.manage)
 *   GET  /dispositions/{id}[/items]           one batch with its items and log
 *   POST /dispositions/{id}/approve           {confirm: batch id or code} (records.dispose_approve)
 *   POST /dispositions/{id}/reject            {reason} (records.dispose_approve)
 *   GET  /documents/{id}/disposition          the metadata stub of a disposed document
 *   GET  /documents/{id}/disposition-certificate   the certificate of destruction (PDF)
 *   GET  /audit/export, /audit/exports/{id}[/download]   CSV export jobs (audit.export)
 */
import { z } from 'zod';
import { UserSummarySchema } from './iam.js';
import { PageQuerySchema, cursorPage } from './pagination.js';
import { HoldRefSchema } from './records-shared.js';
import { RetentionActionSchema, RetentionTriggerSchema } from './records.js';
import { DocumentStatusSchema } from './phase1/index.js';

const Iso = z.iso.datetime({ offset: true });

/** Most documents one batch can carry. */
export const DISPOSITION_BATCH_MAX = 1000;

/**
 * Why a document is excluded from a batch or an item was not executed: a code plus parameters (the UI translates it).
 * `LEGAL_HOLD_ACTIVE` (with the holds), `NOT_DUE` (the due date moved or the clock is earlier), `IN_BATCH` (already in an open batch), `NOT_ELIGIBLE` (its status
 * is not active or retained), `DOCUMENT_GONE` (deleted), `ACTION_NOT_SUPPORTED` (review and transfer are not executed yet),
 * `ERROR` (the executor failed on it; `message`).
 */
export const DispositionReasonSchema = z
  .discriminatedUnion('code', [
    z.object({ code: z.literal('LEGAL_HOLD_ACTIVE'), holds: z.array(HoldRefSchema) }),
    z.object({ code: z.literal('NOT_DUE') }),
    z.object({ code: z.literal('IN_BATCH'), batch: z.object({ id: z.uuid(), code: z.string() }) }),
    z.object({ code: z.literal('NOT_ELIGIBLE'), status: z.string() }),
    z.object({ code: z.literal('DOCUMENT_GONE') }),
    z.object({ code: z.literal('ACTION_NOT_SUPPORTED') }),
    z.object({ code: z.literal('ERROR'), message: z.string() }),
  ])
  .meta({ id: 'DispositionReason' });
export type DispositionReason = z.infer<typeof DispositionReasonSchema>;

export const DISPOSITION_BATCH_STATUS_VALUES = ['pending_approval', 'approved', 'rejected', 'executing', 'done', 'partially_failed'] as const;
export const DispositionBatchStatusSchema = z.enum(DISPOSITION_BATCH_STATUS_VALUES).meta({ id: 'DispositionBatchStatus' });
export type DispositionBatchStatus = z.infer<typeof DispositionBatchStatusSchema>;
export const DispositionItemStatusSchema = z.enum(['pending', 'done', 'skipped', 'failed']).meta({ id: 'DispositionItemStatus' });

// ---- due list and sweep ----

export const RetentionDueQuerySchema = PageQuerySchema.extend({
  /** `eligible`: can be proposed now; `held`: excluded by a legal hold; `all` (default). */
  state: z.enum(['all', 'eligible', 'held']).default('all'),
  scheduleId: z.uuid().optional(),
  /** Document name contains. */
  q: z.string().trim().min(1).max(200).optional(),
});
export type RetentionDueQuery = z.infer<typeof RetentionDueQuerySchema>;

export const DueBatchRefSchema = z.object({ id: z.uuid(), code: z.string(), status: DispositionBatchStatusSchema }).meta({ id: 'DueBatchRef' });

export const RetentionDueItemSchema = z
  .object({
    documentId: z.uuid(),
    name: z.string(),
    folderPath: z.string().nullable(),
    status: DocumentStatusSchema,
    scheduleId: z.uuid(),
    scheduleCode: z.string(),
    scheduleName: z.string(),
    trigger: RetentionTriggerSchema,
    action: RetentionActionSchema,
    approvalRequired: z.boolean(),
    /** Date the retention clock started (the trigger). */
    startAt: Iso.nullable(),
    dueAt: Iso,
    isRecord: z.boolean(),
    held: z.boolean(),
    holds: z.array(HoldRefSchema),
    /** Why it cannot be proposed now (`LEGAL_HOLD_ACTIVE` with the holds); null when eligible. */
    excluded: DispositionReasonSchema.nullable(),
    /** The open batch that already carries it, if any (it is then not proposable again). */
    batch: DueBatchRefSchema.nullable(),
  })
  .meta({ id: 'RetentionDueItem' });
export type RetentionDueItem = z.infer<typeof RetentionDueItemSchema>;

export const RetentionDuePageSchema = cursorPage(RetentionDueItemSchema)
  .extend({
    /** The clock used (the dev clock moves it). */
    now: Iso,
    /** Counts over the whole due set (not just this page): due, eligible (not held, not yet in a batch), held, inBatch. */
    totals: z.object({ due: z.number().int(), eligible: z.number().int(), held: z.number().int(), inBatch: z.number().int() }),
  })
  .meta({ id: 'RetentionDuePage' });
export type RetentionDuePage = z.infer<typeof RetentionDuePageSchema>;

export const RetentionSweepRequestSchema = z.object({
  /** Report only; nothing is written (no audit row, no batch). */
  dryRun: z.boolean().default(false),
  /** Propose the eligible documents as a `pending_approval` batch (source `sweep`). The daily cron does not. */
  createBatch: z.boolean().default(false),
}).meta({ id: 'RetentionSweepRequest' });
export type RetentionSweepRequest = z.infer<typeof RetentionSweepRequestSchema>;

export const RetentionSweepResultSchema = z
  .object({
    dryRun: z.boolean(),
    now: Iso,
    /** The per-run cap (documents examined per run). */
    cap: z.number().int(),
    /** Due documents examined this run (at most `cap`). */
    scanned: z.number().int(),
    /** Not held and not in a batch yet. */
    eligible: z.number().int(),
    held: z.number().int(),
    alreadyBatched: z.number().int(),
    /** More due documents exist than `cap`: run again. */
    capped: z.boolean(),
    /** Up to 100 excluded documents with their reason. */
    excluded: z.array(z.object({ documentId: z.uuid(), name: z.string(), reason: DispositionReasonSchema })),
    batchId: z.uuid().nullable(),
    batchCode: z.string().nullable(),
  })
  .meta({ id: 'RetentionSweepResult' });
export type RetentionSweepResult = z.infer<typeof RetentionSweepResultSchema>;

// ---- batches ----

export const DispositionCountsSchema = z.object({ pending: z.number().int(), done: z.number().int(), skipped: z.number().int(), failed: z.number().int() }).meta({ id: 'DispositionCounts' });

export const DispositionBatchSchema = z
  .object({
    id: z.uuid(),
    /** The short code, e.g. `DB-7K3F9Q`: what a person types to approve (the id works too). */
    code: z.string(),
    status: DispositionBatchStatusSchema,
    source: z.enum(['manual', 'sweep']),
    /** Every schedule in the batch has approvalRequired=false: it went straight to `approved`. */
    autoApproved: z.boolean(),
    itemCount: z.number().int(),
    counts: DispositionCountsSchema,
    requestedBy: UserSummarySchema.nullable(),
    requestedAt: Iso,
    approvedBy: UserSummarySchema.nullable(),
    approvedAt: Iso.nullable(),
    rejectedBy: UserSummarySchema.nullable(),
    rejectedAt: Iso.nullable(),
    rejectReason: z.string().nullable(),
    startedAt: Iso.nullable(),
    finishedAt: Iso.nullable(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'DispositionBatch' });
export type DispositionBatch = z.infer<typeof DispositionBatchSchema>;

export const ListDispositionsQuerySchema = PageQuerySchema.extend({ status: DispositionBatchStatusSchema.optional() });
export type ListDispositionsQuery = z.infer<typeof ListDispositionsQuerySchema>;
export const DispositionBatchPageSchema = cursorPage(DispositionBatchSchema).meta({ id: 'DispositionBatchPage' });
export type DispositionBatchPage = z.infer<typeof DispositionBatchPageSchema>;

export const DispositionItemSchema = z
  .object({
    id: z.uuid(),
    documentId: z.uuid(),
    name: z.string(),
    folderPath: z.string().nullable(),
    scheduleCode: z.string(),
    action: RetentionActionSchema,
    dueAt: Iso,
    status: DispositionItemStatusSchema,
    reason: DispositionReasonSchema.nullable(),
    executedAt: Iso.nullable(),
    /** A certificate of destruction exists (status done). */
    certificate: z.boolean(),
  })
  .meta({ id: 'DispositionItem' });
export type DispositionItem = z.infer<typeof DispositionItemSchema>;

export const DispositionLogEntrySchema = z
  .object({
    id: z.uuid(),
    at: Iso,
    actor: UserSummarySchema.nullable(),
    /** created, auto_approved, approved, rejected, executing, item_done, item_skipped, item_failed, done, partially_failed. */
    kind: z.string(),
    documentId: z.uuid().nullable(),
    details: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'DispositionLogEntry' });

export const DispositionBatchDetailSchema = DispositionBatchSchema.extend({
  /** The first 200 items by name; page the rest with GET /dispositions/{id}/items. */
  items: z.array(DispositionItemSchema),
  itemsNextCursor: z.string().nullable(),
  /** Who, when, what (oldest first, at most 500 entries). */
  log: z.array(DispositionLogEntrySchema),
}).meta({ id: 'DispositionBatchDetail' });
export type DispositionBatchDetail = z.infer<typeof DispositionBatchDetailSchema>;

export const DispositionIdParamSchema = z.object({ id: z.uuid() });
export const DispositionItemsQuerySchema = PageQuerySchema.extend({ status: DispositionItemStatusSchema.optional() });
export type DispositionItemsQuery = z.infer<typeof DispositionItemsQuerySchema>;
export const DispositionItemPageSchema = cursorPage(DispositionItemSchema).meta({ id: 'DispositionItemPage' });

export const CreateDispositionSchema = z
  .object({
    /** Due documents to propose (up to 1000). Exactly one of `documentIds` and `all`. */
    documentIds: z.array(z.uuid()).min(1).max(DISPOSITION_BATCH_MAX).optional(),
    /** Every eligible due document, up to 1000 (oldest due first). */
    all: z.literal(true).optional(),
    /** With `all`: only this schedule. */
    scheduleId: z.uuid().optional(),
  })
  .refine((v) => (v.documentIds ? 1 : 0) + (v.all ? 1 : 0) === 1, { message: 'Give exactly one of documentIds and all' })
  .meta({ id: 'CreateDisposition' });
export type CreateDisposition = z.infer<typeof CreateDispositionSchema>;

export const CreateDispositionResultSchema = DispositionBatchSchema.extend({
  /** Requested documents left out, with the reason (held, not due ...). */
  skipped: z.array(z.object({ documentId: z.uuid(), name: z.string().nullable(), reason: DispositionReasonSchema })),
}).meta({ id: 'CreateDispositionResult' });

export const ApproveDispositionSchema = z.object({
  /** The batch id or its code (`DB-7K3F9Q`), typed by the approver. Anything else is 422 CONFIRMATION_MISMATCH. */
  confirm: z.string().trim().min(1).max(100),
}).meta({ id: 'ApproveDisposition' });
export const RejectDispositionSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).meta({ id: 'RejectDisposition' });

// ---- the stub and the certificate ----

export const DocumentDispositionSchema = z
  .object({
    documentId: z.uuid(),
    name: z.string(),
    folderPath: z.string().nullable(),
    templateName: z.string().nullable(),
    scheduleCode: z.string(),
    scheduleName: z.string().nullable(),
    action: RetentionActionSchema,
    wasRecord: z.boolean(),
    disposedAt: Iso,
    batch: z.object({ id: z.uuid(), code: z.string() }),
    approvedBy: UserSummarySchema.nullable(),
    versionCount: z.number().int(),
    pageCount: z.number().int(),
    sizeBytes: z.number().int(),
    certificateNo: z.string(),
    /** `GET` it for the PDF. */
    certificateUrl: z.string(),
  })
  .meta({ id: 'DocumentDisposition' });
export type DocumentDisposition = z.infer<typeof DocumentDispositionSchema>;

// ---- audit export ----

export const AuditExportQuerySchema = z.object({
  actorId: z.uuid().optional(),
  action: z.string().max(100).optional(),
  resourceType: z.string().max(50).optional(),
  resourceId: z.uuid().optional(),
  documentId: z.uuid().optional(),
  outcome: z.enum(['success', 'denied', 'error']).optional(),
  from: Iso.optional(),
  to: Iso.optional(),
});
export type AuditExportQuery = z.infer<typeof AuditExportQuerySchema>;

export const AuditExportSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(['queued', 'running', 'done', 'failed']),
    rowCount: z.number().int().nullable(),
    /** The export hit the row cap (200000); narrow the filter. */
    truncated: z.boolean(),
    error: z.string().nullable(),
    createdAt: Iso,
    finishedAt: Iso.nullable(),
    expiresAt: Iso,
    statusUrl: z.string(),
    /** Set when done. */
    downloadUrl: z.string().nullable(),
  })
  .meta({ id: 'AuditExport' });
export type AuditExport = z.infer<typeof AuditExportSchema>;
export const AuditExportIdParamSchema = z.object({ id: z.uuid() });
export const AUDIT_EXPORT_ROW_CAP = 200_000;

// ---- dev GC ----

/** DEV ONLY (DEV_CLOCK=1): `POST /dev/gc`. */
export const DevGcRequestSchema = z.object({ graceHours: z.number().min(0).max(24 * 365).default(0) }).meta({ id: 'DevGcRequest' });
export type DevGcRequest = z.infer<typeof DevGcRequestSchema>;
export const DevGcResponseSchema = z
  .object({
    status: z.enum(['ok', 'error']),
    graceHours: z.number(),
    /** Blobs deleted (rows and storage objects). */
    deleted: z.number().int(),
    bytes: z.number(),
    /** Still referenced although past the grace period (shared with a live document, or used by it alone). */
    skippedShared: z.number().int(),
    /** Of those, used by a document under legal hold. */
    skippedHeld: z.number().int(),
    /** A reference appeared while deleting. */
    skippedRace: z.number().int(),
    error: z.string().nullable(),
  })
  .meta({ id: 'DevGcResponse' });
export type DevGcResponse = z.infer<typeof DevGcResponseSchema>;
