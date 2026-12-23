/**
 * Phase 1 CORE contracts (T0.11, D-12): DTOs that land in Phase 0 behind 501 stubs so the UI can build on
 * mocks. Endpoints: POST/PATCH /folders, GET/PATCH /documents/{id}, checkout/check-in, versions, activity.
 * Content, uploads and ingest DTOs are PIPE's (T0.24).
 */
import { z } from 'zod';
import { UserSummarySchema } from '../iam.js';
import { OcrLanguage } from '../ingest/ingest.js';
import { PageQuerySchema, cursorPage } from '../pagination.js';
import { DocumentActionsSchema, HoldRefSchema } from '../records-shared.js';
import { RightsSchema } from '../rights.js';
import { TemplateRefSchema } from '../template-ref.js';

/** Document lifecycle statuses (D-10). */
export const DOCUMENT_STATUSES = [
  'captured',
  'processing',
  'review',
  'filed',
  'in_workflow',
  'active',
  'retained',
  'disposition_pending',
  'disposed',
  'failed',
  'trashed',
] as const;
export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof DocumentStatusSchema>;

const dateTime = () => z.iso.datetime({ offset: true });

export const DocumentLockSchema = z
  .object({ lockedBy: UserSummarySchema, lockedAt: dateTime(), expiresAt: dateTime() })
  .meta({ id: 'DocumentLock' });
export type DocumentLock = z.infer<typeof DocumentLockSchema>;

export const DocumentVersionSchema = z
  .object({
    id: z.uuid(),
    versionNo: z.number().int().positive(),
    label: z.string().nullable(),
    mime: z.string().nullable(),
    originalFilename: z.string().nullable(),
    pageCount: z.number().int().nullable(),
    sizeBytes: z.number().int().nullable(),
    comment: z.string().nullable(),
    source: z.enum(['ingest', 'checkin', 'restore']),
    /** For `source: "restore"`: the version this one copies (same blob). Null otherwise (T3.01). */
    restoredFrom: z.number().int().positive().nullable(),
    createdAt: dateTime(),
    createdBy: UserSummarySchema,
  })
  .meta({ id: 'DocumentVersion' });
export type DocumentVersion = z.infer<typeof DocumentVersionSchema>;

export const DocumentSchema = z
  .object({
    id: z.uuid(),
    folderId: z.uuid(),
    name: z.string(),
    status: DocumentStatusSchema,
    /** Current pipeline stage while processing, e.g. `normalize`; null otherwise. */
    processingStage: z.string().nullable(),
    /** Failure code when `status = failed` (e.g. `UNSUPPORTED_TYPE`); null otherwise. */
    failureReason: z.string().nullable(),
    currentVersion: DocumentVersionSchema.nullable(),
    lock: DocumentLockSchema.nullable(),
    legalHold: z.boolean(),
    /** Active legal holds (ids and names); `legalHold` is true iff this is non-empty (T14.04). */
    holds: z.array(HoldRefSchema),
    /** Declared record: status `retained`, content and metadata frozen (T14.03). */
    isRecord: z.boolean(),
    /** Per-action guards with reason codes the UI translates (T14.04). */
    actions: DocumentActionsSchema,
    rights: RightsSchema,
    /** The document's metadata template (T4.02); null when it has none. */
    template: TemplateRefSchema.nullable(),
    createdAt: dateTime(),
    updatedAt: dateTime(),
    createdBy: UserSummarySchema,
    /** Optimistic concurrency: send `If-Match: W/"<rowVersion>"` (also returned as the `ETag` header). */
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Document' });
export type Document = z.infer<typeof DocumentSchema>;

// ---- requests ----

export const CreateFolderSchema = z
  .object({ parentId: z.uuid(), name: z.string().trim().min(1).max(255) })
  .meta({ id: 'CreateFolder' });
export type CreateFolder = z.infer<typeof CreateFolderSchema>;

/** `PATCH /folders/{id}` (If-Match). Move arrives in Phase 2. */
export const UpdateFolderSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    /** OCR language of the folder (T8.02); `null` clears it (inherit). */
    ocrLanguage: OcrLanguage.nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.ocrLanguage !== undefined, { message: 'Send name and/or ocrLanguage' })
  .meta({ id: 'UpdateFolder' });
export type UpdateFolder = z.infer<typeof UpdateFolderSchema>;

/** `PATCH /documents/{id}` (If-Match). */
export const UpdateDocumentSchema = z.object({ name: z.string().trim().min(1).max(255) }).meta({ id: 'UpdateDocument' });
export type UpdateDocument = z.infer<typeof UpdateDocumentSchema>;

/** `POST /documents/{id}/checkin` (Idempotency-Key, If-Match). With uploadId → new_version ingest (202). */
export const CheckinSchema = z
  .object({ uploadId: z.uuid().optional(), comment: z.string().max(2000).optional() })
  .meta({ id: 'Checkin' });
export type Checkin = z.infer<typeof CheckinSchema>;

export const CheckinAcceptedSchema = z
  .object({ ingestJobId: z.uuid(), location: z.string() })
  .meta({ id: 'CheckinAccepted' });
export type CheckinAccepted = z.infer<typeof CheckinAcceptedSchema>;

/** `POST …/checkin` returns 202 `CheckinAccepted` (with uploadId) or 200 `Document` (lock released, no file). */
export const CheckinResultSchema = z.union([CheckinAcceptedSchema, DocumentSchema]);
export type CheckinResult = z.infer<typeof CheckinResultSchema>;

/** `DELETE …/checkout?force=true`: someone other than the holder breaks the lock (needs MANAGE_ACL; audited). */
export const CancelCheckoutQuerySchema = z.object({
  force: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const DocumentVersionsPageSchema = cursorPage(DocumentVersionSchema).meta({ id: 'DocumentVersionsPage' });

export const ActivityEntrySchema = z
  .object({
    id: z.string(),
    occurredAt: dateTime(),
    /** e.g. `document.viewed`, `document.checked_in`. */
    action: z.string(),
    actor: UserSummarySchema.nullable(),
    versionNo: z.number().int().nullable(),
    details: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'ActivityEntry' });
export type ActivityEntry = z.infer<typeof ActivityEntrySchema>;

export const ActivityPageSchema = cursorPage(ActivityEntrySchema).meta({ id: 'ActivityPage' });

export const DocumentIdParamSchema = z.object({ id: z.uuid() });
export const DocumentVersionParamSchema = z.object({ id: z.uuid(), n: z.coerce.number().int().positive() });
export const ActivityQuerySchema = PageQuerySchema;
export const VersionsQuerySchema = PageQuerySchema;
