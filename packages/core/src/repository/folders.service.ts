import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type Folder,
  type FolderChild,
  type FolderChildrenPage,
  type FolderWithAncestors,
  type PageQuery,
} from '@dms/contracts';
import type { Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { displayPath, pathLabel } from './folder-paths.js';

/** All rights (Owner preset, 13 bits). Phase 1 seeds "everyone: Owner on Root" (D-31). */
export const OWNER_MASK = 0b1_1111_1111_1111;

interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  created_at: Date;
}

const ChildCursor = z.object({ n: z.string(), id: z.uuid() });

/** Folder read slice (T0.09). Authorization v0 (T1.02) wraps these loaders; RLS already scopes the tenant. */
@Injectable()
export class FoldersService {
  constructor(private readonly db: TenantDb) {}

  async getRoot(): Promise<Folder> {
    return this.db.read(async (trx) => {
      const root = await folderQuery(trx).where('parent_id', 'is', null).executeTakeFirst();
      if (!root) throw new AppError('NOT_FOUND', 'This workspace has no root folder yet');
      return toFolder(root, [root.name]);
    });
  }

  async getWithAncestors(id: string): Promise<FolderWithAncestors> {
    return this.db.read(async (trx) => {
      const f = await folderQuery(trx).where('id', '=', id).executeTakeFirst();
      if (!f) throw new AppError('NOT_FOUND', 'Folder not found');
      const ancestors = await folderQuery(trx)
        .where((eb) => eb(eb.ref('path'), '@>', eb.val(f.path).$castTo<string>()))
        .where('id', '<>', f.id)
        .orderBy((eb) => eb.fn('nlevel', [eb.ref('path')]))
        .execute();
      const names: string[] = [];
      const ancestorDtos = ancestors.map((a) => {
        names.push(a.name);
        return toFolder(a, [...names]);
      });
      return { ...toFolder(f, [...names, f.name]), ancestors: ancestorDtos };
    });
  }

  /** Folders first (then documents from Phase 1), each ordered by name; keyset pagination. */
  async children(id: string, page: PageQuery): Promise<FolderChildrenPage> {
    return this.db.read(async (trx) => {
      const parent = await trx.selectFrom('folder').select('id').where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
      if (!parent) throw new AppError('NOT_FOUND', 'Folder not found');
      let after: z.infer<typeof ChildCursor> | null = null;
      if (page.cursor) {
        after = decodeCursor(page.cursor, ChildCursor);
        if (!after) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
      }
      let q = trx
        .selectFrom('folder')
        .select((eb) => ['id', 'name', 'updated_at', eb.fn<string>('lower', [eb.ref('name')]).as('sort_key')])
        .where('parent_id', '=', id)
        .where('deleted_at', 'is', null)
        .orderBy((eb) => eb.fn('lower', [eb.ref('name')]))
        .orderBy('id')
        .limit(page.limit + 1);
      if (after) {
        const a = after;
        q = q.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('name')]), eb.ref('id')), '>', eb.tuple(a.n, a.id)));
      }
      const rows = await q.execute();
      const more = rows.length > page.limit;
      const pageRows = rows.slice(0, page.limit);
      const items: FolderChild[] = pageRows.map((r) => ({
        kind: 'folder',
        id: r.id,
        name: r.name,
        updatedAt: r.updated_at.toISOString(),
      }));
      const last = pageRows.at(-1);
      return { items, nextCursor: more && last ? encodeCursor({ n: last.sort_key, id: last.id }) : null };
    });
  }

  /**
   * Seed the tenant root (D-39 step 4), idempotent: root ACL "everyone: Owner" + root folder named after the
   * tenant. Runs inside the caller's tenant transaction.
   */
  static async seedRoot(trx: Tx, tenantId: string, rootName: string): Promise<{ rootId: string; created: boolean }> {
    const existing = await trx.selectFrom('folder').select('id').where('parent_id', 'is', null).executeTakeFirst();
    if (existing) return { rootId: existing.id, created: false };
    const aclId = newId();
    const rootId = newId();
    await trx.insertInto('acl').values({ tenant_id: tenantId, id: aclId, name: 'Root' }).execute();
    await trx
      .insertInto('acl_entry')
      .values({ tenant_id: tenantId, id: newId(), acl_id: aclId, principal_type: 'everyone', principal_id: null, allow_mask: OWNER_MASK })
      .execute();
    await trx
      .insertInto('folder')
      .values({ tenant_id: tenantId, id: rootId, parent_id: null, name: rootName, path: pathLabel(rootId), acl_id: aclId })
      .execute();
    return { rootId, created: true };
  }
}

function folderQuery(trx: Tx) {
  return trx.selectFrom('folder').select(['id', 'parent_id', 'name', 'path', 'created_at']).where('deleted_at', 'is', null);
}

function toFolder(r: FolderRow, names: string[]): Folder {
  return { id: r.id, name: r.name, parentId: r.parent_id, path: displayPath(names), createdAt: r.created_at.toISOString() };
}
