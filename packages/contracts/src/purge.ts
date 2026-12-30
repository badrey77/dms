/**
 * Permanent deletion of trashed documents (docs/planning/doc-purge-interfaces.md). Permission `documents.purge`.
 *   POST /documents/{id}/purge   {confirmName}                    204
 *   POST /trash/purge            {olderThanDays?, confirm}        202 operation (GET /operations/{id})
 */
import { z } from 'zod';

/** What `POST /trash/purge` wants typed, whatever the language of the screen. */
export const EMPTY_TRASH_CONFIRMATION = 'EMPTY TRASH';

export const PurgeDocumentSchema = z
  .object({ confirmName: z.string().max(500).describe("The document's current name, exactly") })
  .meta({ id: 'PurgeDocument' });
export type PurgeDocument = z.infer<typeof PurgeDocumentSchema>;

export const EmptyTrashSchema = z
  .object({
    olderThanDays: z.number().int().min(0).max(36500).default(0).describe('Only documents trashed at least this many days ago (0 = all)'),
    confirm: z.string().max(100).describe('Must be "EMPTY TRASH"'),
  })
  .meta({ id: 'EmptyTrash' });
export type EmptyTrash = z.infer<typeof EmptyTrashSchema>;
