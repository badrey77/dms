import { z } from 'zod';
import { OcrLanguage } from './ingest/ingest.js';
import { UserSummarySchema } from './iam.js';
import { PageQuerySchema, cursorPage } from './pagination.js';
import { DocumentActionsSchema, HoldRefSchema } from './records-shared.js';
import { RightsSchema } from './rights.js';

/**
 * A folder. `path` is the human-readable path from the root, e.g. `/Acme Corp/Finance` (names joined by `/`;
 * a `/` inside a name is kept as-is). The root folder is named after the tenant and has `parentId: null`.
 */
export const FolderSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    parentId: z.uuid().nullable(),
    path: z.string(),
    createdAt: z.iso.datetime({ offset: true }),
    /** The caller's effective rights (D-16). */
    rights: RightsSchema,
    /** Optimistic concurrency: send `If-Match: W/"<rowVersion>"` on rename (also the `ETag` header). */
    rowVersion: z.number().int(),
    /** OCR language set on this folder (null/absent: inherited from the parent folders, then the workspace). */
    ocrLanguage: OcrLanguage.nullable().optional(),
  })
  .meta({ id: 'Folder' });
export type Folder = z.infer<typeof FolderSchema>;

/** `GET /folders/{id}`: the folder plus its ancestors, root first (empty for the root). */
export const FolderWithAncestorsSchema = FolderSchema.extend({
  ancestors: z.array(FolderSchema),
}).meta({ id: 'FolderWithAncestors' });
export type FolderWithAncestors = z.infer<typeof FolderWithAncestorsSchema>;

export const ChildKindSchema = z.enum(['folder', 'document']);

/** Lock summary on a child row (same shape as `DocumentLock`). */
const ChildLockSchema = z.object({
  lockedBy: UserSummarySchema,
  lockedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
});

/**
 * One row of `GET /folders/{id}/children`. Folders come first, then documents, each by name.
 * Every row carries `rights` (D-16). Document rows also carry `status`, `processingStage`, `lock`,
 * `legalHold`, `currentVersionNo`, `mime`, `pageCount` (absent on folder rows).
 */
export const FolderChildSchema = z
  .object({
    kind: ChildKindSchema,
    id: z.uuid(),
    name: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
    rights: RightsSchema,
    status: z
      .enum(['captured', 'processing', 'review', 'filed', 'in_workflow', 'active', 'retained', 'disposition_pending', 'disposed', 'failed', 'trashed'])
      .optional(),
    processingStage: z.string().nullable().optional(),
    failureReason: z.string().nullable().optional(),
    lock: ChildLockSchema.nullable().optional(),
    legalHold: z.boolean().optional(),
    /** Active legal holds on the document (T14.04); document rows only. `legalHold` stays the boolean. */
    holds: z.array(HoldRefSchema).optional(),
    /** Declared record: content and metadata are frozen (T14.03). */
    isRecord: z.boolean().optional(),
    /** Per-action guards with reason codes (T14.04); document rows only. */
    actions: DocumentActionsSchema.optional(),
    currentVersionNo: z.number().int().nullable().optional(),
    mime: z.string().nullable().optional(),
    pageCount: z.number().int().nullable().optional(),
    sizeBytes: z.number().int().nullable().optional(),
  })
  .meta({ id: 'FolderChild' });
export type FolderChild = z.infer<typeof FolderChildSchema>;

export const FolderChildrenPageSchema = cursorPage(FolderChildSchema).meta({
  id: 'FolderChildrenPage',
});
export type FolderChildrenPage = z.infer<typeof FolderChildrenPageSchema>;

export const FolderChildrenQuerySchema = PageQuerySchema;

export const FolderIdParamSchema = z.object({ id: z.uuid() });
