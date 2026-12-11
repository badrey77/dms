/**
 * Phase 3 "Better reading" (CORE): restore a version as new (T3.01) and recent documents (T3.02).
 * See docs/planning/phase3-interfaces.md.
 */
import { z } from 'zod';
import { DocumentListItemSchema } from './file-operations.js';

// ---- T3.01 ----

/** `POST /documents/{id}/versions/{n}/restore` (If-Match; Idempotency-Key optional) → 201 Document. */
export const RestoreVersionSchema = z
  .object({ comment: z.string().trim().max(2000).optional() })
  .meta({ id: 'RestoreVersion' });
export type RestoreVersion = z.infer<typeof RestoreVersionSchema>;
/** The request body as validated by the API: no body at all means `{}`. */
export const RestoreVersionBodySchema = z.preprocess((v) => v ?? {}, RestoreVersionSchema);

// ---- T3.02 ----

export const RECENT_DOCUMENTS_MAX = 50;

export const RecentDocumentsQuerySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(RECENT_DOCUMENTS_MAX).default(20),
});
export type RecentDocumentsQuery = z.infer<typeof RecentDocumentsQuerySchema>;

/** A document the caller viewed, with the D-16 list fields; filtered by the caller's current rights. */
export const RecentDocumentSchema = DocumentListItemSchema.extend({
  lastViewedAt: z.iso.datetime({ offset: true }),
  /** The version last viewed (null when unknown). */
  lastVersionNo: z.number().int().positive().nullable(),
}).meta({ id: 'RecentDocument' });
export type RecentDocument = z.infer<typeof RecentDocumentSchema>;

export const RecentDocumentsPageSchema = z
  .object({ items: z.array(RecentDocumentSchema), nextCursor: z.string().nullable() })
  .meta({ id: 'RecentDocumentsPage' });
export type RecentDocumentsPage = z.infer<typeof RecentDocumentsPageSchema>;
