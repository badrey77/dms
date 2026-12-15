/**
 * File operations (T2.06): move, trash, restore, and the documents list used by the Trash view.
 *
 * - `POST /folders/{id}/move`, `POST /documents/{id}/move` {targetFolderId} (If-Match): EDIT_META on the item and
 *   CREATE on the target. 409 NAME_CONFLICT (folders), 409 INVALID_MOVE (into itself / a descendant / the root).
 * - `DELETE /documents/{id}` (If-Match) → 200 Document (status `trashed`): DELETE right; 409 LEGAL_HOLD_ACTIVE,
 *   DOCUMENT_LOCKED (someone else's lock), INVALID_TRANSITION (record, in capture…).
 * - `POST /documents/{id}/restore` → 200 Document (previous status): DELETE right; 409 CONFLICT when its folder is
 *   in the trash.
 * - `DELETE /folders/{id}` (If-Match) → 204: DELETE right, empty folders only (409 FOLDER_NOT_EMPTY).
 * - `POST /folders/{id}/restore` → 200 Folder: DELETE right; 409 NAME_CONFLICT / CONFLICT (parent in the trash).
 * - `GET /documents?status=trashed&trashedBy=me` (also `checkedOutBy=me`, `folderId`): ACL-filtered list.
 */
import { z } from 'zod';
import { FolderChildSchema } from './folders.js';
import { UserSummarySchema } from './iam.js';
import { PageQuerySchema, cursorPage } from './pagination.js';
import { DocumentStatusSchema } from './phase1/index.js';

export const MoveSchema = z.object({ targetFolderId: z.uuid() }).meta({ id: 'Move' });
export type Move = z.infer<typeof MoveSchema>;

export const DocumentListQuerySchema = PageQuerySchema.extend({
  status: DocumentStatusSchema.optional(),
  /** `me` or a user id. Implies status=trashed. */
  trashedBy: z.union([z.literal('me'), z.uuid()]).optional(),
  checkedOutBy: z.literal('me').optional(),
  folderId: z.uuid().optional(),
  /** Name contains (case-insensitive), e.g. the link picker (T4.04). */
  q: z.string().trim().min(1).max(100).optional(),
});
export type DocumentListQuery = z.infer<typeof DocumentListQuerySchema>;

/** A document row with D-16 list fields, plus where it lives and, in the trash, who trashed it and when. */
export const DocumentListItemSchema = FolderChildSchema.extend({
  folderId: z.uuid(),
  /** Human-readable path of the folder, e.g. `/Acme Corp/Finance`. */
  folderPath: z.string(),
  trashedAt: z.iso.datetime({ offset: true }).nullable(),
  trashedBy: UserSummarySchema.nullable(),
}).meta({ id: 'DocumentListItem' });
export type DocumentListItem = z.infer<typeof DocumentListItemSchema>;

export const DocumentListPageSchema = cursorPage(DocumentListItemSchema).meta({ id: 'DocumentListPage' });
export type DocumentListPage = z.infer<typeof DocumentListPageSchema>;

/** `POST /documents/{id}/break-glass` (permission `acl.break_glass`): time-boxed read access with a reason. */
export const BreakGlassSchema = z
  .object({ reason: z.string().trim().min(10).max(2000), minutes: z.number().int().min(5).max(240).default(30) })
  .meta({ id: 'BreakGlass' });
export type BreakGlass = z.infer<typeof BreakGlassSchema>;

export const BreakGlassGrantSchema = z
  .object({ documentId: z.uuid(), expiresAt: z.iso.datetime({ offset: true }), reason: z.string() })
  .meta({ id: 'BreakGlassGrant' });
export type BreakGlassGrant = z.infer<typeof BreakGlassGrantSchema>;
