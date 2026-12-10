import { z } from 'zod';
import { PageQuerySchema, cursorPage } from './pagination.js';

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
  })
  .meta({ id: 'Folder' });
export type Folder = z.infer<typeof FolderSchema>;

/** `GET /folders/{id}`: the folder plus its ancestors, root first (empty for the root). */
export const FolderWithAncestorsSchema = FolderSchema.extend({
  ancestors: z.array(FolderSchema),
}).meta({ id: 'FolderWithAncestors' });
export type FolderWithAncestors = z.infer<typeof FolderWithAncestorsSchema>;

export const ChildKindSchema = z.enum(['folder', 'document']);

/** One row of `GET /folders/{id}/children`. Folders come first, then documents, each by name. */
export const FolderChildSchema = z
  .object({
    kind: ChildKindSchema,
    id: z.uuid(),
    name: z.string(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: 'FolderChild' });
export type FolderChild = z.infer<typeof FolderChildSchema>;

export const FolderChildrenPageSchema = cursorPage(FolderChildSchema).meta({
  id: 'FolderChildrenPage',
});
export type FolderChildrenPage = z.infer<typeof FolderChildrenPageSchema>;

export const FolderChildrenQuerySchema = PageQuerySchema;

export const FolderIdParamSchema = z.object({ id: z.uuid() });
