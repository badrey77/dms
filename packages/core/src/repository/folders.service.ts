import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  newId,
  type Folder,
  type FolderChild,
  type FolderChildrenPage,
  type FolderWithAncestors,
  type PageQuery,
} from '@dms/contracts';
import { FolderCreated, FolderRenamed } from '@dms/contracts/events';
import { applyDocumentOverlays, folderRights } from '@dms/domain/acl';
import { IN_CAPTURE } from '@dms/domain/lifecycle';
import { ALL_RIGHTS, Rights, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService, aclFilter } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { FolderAccess, type FolderRow } from './folder-access.js';
import { childPath, displayPath, pathLabel } from './folder-paths.js';

/** All rights (Owner preset, 13 bits). Phase 1 seeds "everyone: Owner on Root" (D-31). */
export const OWNER_MASK = ALL_RIGHTS;

const ChildCursor = z.object({ k: z.enum(['f', 'd']), n: z.string(), id: z.uuid() });
type ChildCursorT = z.infer<typeof ChildCursor>;

export interface FolderResult {
  folder: Folder;
  etag: number;
}

/** Postgres unique_violation on a given constraint/index. */
export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const err = e as { code?: string; constraint?: string };
  return err?.code === '23505' && (!constraint || err.constraint === constraint);
}

/**
 * Folders (T0.09 read slice, T1.05 create/rename, T1.07 children with documents). Every single-folder access
 * goes through {@link FolderAccess.load}; lists filter on the caller's readable ACL ids.
 */
@Injectable()
export class FoldersService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: FolderAccess,
    private readonly authz: AuthorizationService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async getRoot(): Promise<Folder> {
    return this.db.read(async (trx) => {
      const root = await trx.selectFrom('folder').select('id').where('parent_id', 'is', null).where('deleted_at', 'is', null).executeTakeFirst();
      if (!root) throw new AppError('NOT_FOUND', 'This workspace has no root folder yet');
      const { folder, mask } = await this.access.load(trx, root.id, Rights.READ_META);
      return toFolder(folder, [folder.name], mask);
    });
  }

  async getWithAncestors(id: string): Promise<FolderWithAncestors> {
    return this.db.read(async (trx) => {
      const { folder: f, mask } = await this.access.load(trx, id, Rights.READ_META);
      const ancestors = await folderQuery(trx)
        .where((eb) => eb(eb.ref('path'), '@>', eb.val(f.path).$castTo<string>()))
        .where('id', '<>', f.id)
        .orderBy((eb) => eb.fn('nlevel', [eb.ref('path')]))
        .execute();
      const masks = await this.access.masks(trx, ancestors.map((a) => a.acl_id));
      const names: string[] = [];
      const ancestorDtos = ancestors.map((a) => {
        names.push(a.name);
        return toFolder(a, [...names], masks.get(a.acl_id) ?? 0);
      });
      return { ...toFolder(f, [...names, f.name], mask), ancestors: ancestorDtos };
    });
  }

  /** The folder's current row version (for ETag headers). */
  async rowVersion(id: string): Promise<number> {
    return this.db.read(async (trx) => (await this.access.load(trx, id, Rights.READ_META)).folder.row_version);
  }

  /**
   * Folders first, then documents, each by `lower(name), id`; keyset pagination across both kinds.
   * ACL-filtered (readable ACL ids) and with the in-capture visibility overlay for documents.
   */
  async children(id: string, page: PageQuery): Promise<FolderChildrenPage> {
    const principal = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      await this.access.load(trx, id, Rights.READ_META);
      let after: ChildCursorT | null = null;
      if (page.cursor) {
        after = decodeCursor(page.cursor, ChildCursor);
        if (!after) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
      }
      const ps = this.authz.principalSetOf(principal);
      const readable = await this.authz.readableAclIds(trx, ps);
      const items: FolderChild[] = [];
      let next: ChildCursorT | null = null;

      if (!after || after.k === 'f') {
        let q = trx
          .selectFrom('folder')
          .select((eb) => ['id', 'name', 'updated_at', 'acl_id', eb.fn<string>('lower', [eb.ref('name')]).as('sort_key')])
          .where('parent_id', '=', id)
          .where('deleted_at', 'is', null)
          .where(aclFilter('acl_id', readable))
          .orderBy((eb) => eb.fn('lower', [eb.ref('name')]))
          .orderBy('id')
          .limit(page.limit + 1);
        if (after) {
          const a = after;
          q = q.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('name')]), eb.ref('id')), '>', eb.tuple(a.n, a.id)));
        }
        const rows = await q.execute();
        const masks = await this.authz.masksForAcls(trx, rows.map((r) => r.acl_id), ps);
        for (const r of rows.slice(0, page.limit)) {
          items.push({ kind: 'folder', id: r.id, name: r.name, updatedAt: r.updated_at.toISOString(), rights: toWireNames(folderRights(masks.get(r.acl_id) ?? 0)) });
        }
        if (rows.length > page.limit) {
          const last = rows[page.limit - 1]!;
          next = { k: 'f', n: last.sort_key, id: last.id };
        }
      }

      if (!next && items.length < page.limit) {
        const room = page.limit - items.length;
        let q = trx
          .selectFrom('document as d')
          .leftJoin('document_version as v', (j) => j.onRef('v.id', '=', 'd.current_version_id'))
          .leftJoin('document_lock as l', (j) => j.onRef('l.document_id', '=', 'd.id').on('l.expires_at', '>', sql<Date>`now()`))
          .select((eb) => [
            'd.id',
            'd.name',
            'd.updated_at',
            'd.acl_id',
            'd.status',
            'd.processing_stage',
            'd.failure_reason',
            'd.legal_hold',
            'd.created_by',
            'v.version_no',
            'v.mime',
            'v.page_count',
            'v.size_bytes',
            'l.locked_by',
            'l.locked_at',
            'l.expires_at',
            eb.fn<string>('lower', [eb.ref('d.name')]).as('sort_key'),
          ])
          .where('d.folder_id', '=', id)
          .where('d.deleted_at', 'is', null)
          .where('d.status', '<>', 'trashed')
          .where(aclFilter('d.acl_id', readable))
          .where(sql<SqlBool>`(d.status <> all(${sql.val([...IN_CAPTURE])}::doc_status[]) or d.created_by = ${principal.userId}::uuid)`)
          .orderBy((eb) => eb.fn('lower', [eb.ref('d.name')]))
          .orderBy('d.id')
          .limit(room + 1);
        if (after?.k === 'd') {
          const a = after;
          q = q.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('d.name')]), eb.ref('d.id')), '>', eb.tuple(a.n, a.id)));
        }
        const rows = await q.execute();
        const masks = await this.authz.masksForAcls(trx, rows.map((r) => r.acl_id), ps);
        const holders = await this.users.summaries(trx, rows.map((r) => r.locked_by));
        for (const r of rows.slice(0, room)) {
          const mask = applyDocumentOverlays(masks.get(r.acl_id) ?? 0, {
            status: r.status,
            createdBy: r.created_by,
            legalHold: r.legal_hold,
            lockedBy: r.locked_by,
            userId: principal.userId,
          });
          items.push({
            kind: 'document',
            id: r.id,
            name: r.name,
            updatedAt: r.updated_at.toISOString(),
            rights: toWireNames(mask),
            status: r.status,
            processingStage: r.processing_stage,
            failureReason: r.failure_reason,
            lock:
              r.locked_by && r.locked_at && r.expires_at
                ? { lockedBy: holders.get(r.locked_by)!, lockedAt: r.locked_at.toISOString(), expiresAt: r.expires_at.toISOString() }
                : null,
            legalHold: r.legal_hold,
            currentVersionNo: r.version_no,
            mime: r.mime,
            pageCount: r.page_count,
            sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
          });
        }
        if (rows.length > room) {
          const last = rows[room - 1]!;
          next = { k: 'd', n: last.sort_key, id: last.id };
        }
      } else if (!next && items.length === page.limit) {
        // The folder page is exactly full: documents may follow.
        next = { k: 'd', n: '', id: '00000000-0000-0000-0000-000000000000' };
      }
      return { items, nextCursor: next ? encodeCursor(next) : null };
    });
  }

  /** `POST /folders` (T1.05): CREATE on the parent; inherits the parent's ACL; unique name per parent. */
  async create(input: { parentId: string; name: string }): Promise<FolderResult> {
    const principal = this.ctx.requirePrincipal();
    const name = input.name.trim();
    try {
      return await this.db.tx(async (trx) => {
        const { folder: parent } = await this.access.load(trx, input.parentId, Rights.CREATE);
        await assertNameFree(trx, input.parentId, name, null);
        const id = newId();
        const row = await trx
          .insertInto('folder')
          .values({
            tenant_id: sql<string>`app_current_tenant()`,
            id,
            parent_id: parent.id,
            name,
            path: childPath(parent.path, id),
            acl_id: parent.acl_id,
            acl_inherited: true,
            created_by: principal.userId,
          })
          .returning(['id', 'parent_id', 'name', 'path', 'acl_id', 'row_version', 'created_at', 'updated_at'])
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'folder.created', resourceType: 'folder', resourceId: id, details: { name, parentId: parent.id } });
        await this.outbox.emit(trx, FolderCreated, { aggregateId: id, payload: { folderId: id, parentId: parent.id, name, rowVersion: row.row_version } });
        const names = await this.pathNames(trx, row.path);
        const mask = (await this.access.masks(trx, [row.acl_id])).get(row.acl_id) ?? 0;
        return { folder: toFolder(row, names, mask), etag: row.row_version };
      });
    } catch (e) {
      if (isUniqueViolation(e, 'folder_name_uq')) throw nameConflict(name);
      throw e;
    }
  }

  /** `PATCH /folders/{id}` (T1.05): rename with If-Match; EDIT_META; unique name per parent. */
  async rename(id: string, ifMatch: string | undefined, input: { name: string }): Promise<FolderResult> {
    const name = input.name.trim();
    try {
      return await this.db.tx(async (trx) => {
        const { folder: f, mask } = await this.access.load(trx, id, Rights.EDIT_META, { forUpdate: true });
        const ok = ifMatchSatisfied(ifMatch, f.row_version);
        if (ok === 'missing') throw new AppError('PRECONDITION_REQUIRED', 'Send If-Match with the folder ETag');
        if (!ok) throw new AppError('VERSION_CONFLICT', 'The folder changed since you loaded it', { currentRowVersion: f.row_version });
        if (name === f.name) return { folder: toFolder(f, await this.pathNames(trx, f.path), mask), etag: f.row_version };
        if (f.parent_id) await assertNameFree(trx, f.parent_id, name, f.id);
        const row = await trx
          .updateTable('folder')
          .set({ name, row_version: sql<number>`row_version + 1` })
          .where('id', '=', id)
          .returning(['id', 'parent_id', 'name', 'path', 'acl_id', 'row_version', 'created_at', 'updated_at'])
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'folder.renamed', resourceType: 'folder', resourceId: id, details: { name, oldName: f.name } });
        await this.outbox.emit(trx, FolderRenamed, { aggregateId: id, payload: { folderId: id, name, oldName: f.name, rowVersion: row.row_version } });
        return { folder: toFolder(row, await this.pathNames(trx, row.path), mask), etag: row.row_version };
      });
    } catch (e) {
      if (isUniqueViolation(e, 'folder_name_uq')) throw nameConflict(name);
      throw e;
    }
  }

  private async pathNames(trx: Tx, path: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('folder')
      .select('name')
      .where((eb) => eb(eb.ref('path'), '@>', eb.val(path).$castTo<string>()))
      .orderBy((eb) => eb.fn('nlevel', [eb.ref('path')]))
      .execute();
    return rows.map((r) => r.name);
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

async function assertNameFree(trx: Tx, parentId: string, name: string, exceptId: string | null): Promise<void> {
  let q = trx
    .selectFrom('folder')
    .select('id')
    .where('parent_id', '=', parentId)
    .where('deleted_at', 'is', null)
    .where((eb) => eb(eb.fn('lower', [eb.ref('name')]), '=', name.toLowerCase()));
  if (exceptId) q = q.where('id', '<>', exceptId);
  if (await q.executeTakeFirst()) throw nameConflict(name);
}

function nameConflict(name: string): AppError {
  return new AppError('NAME_CONFLICT', `A folder named "${name}" already exists here`);
}

function folderQuery(trx: Tx) {
  return trx
    .selectFrom('folder')
    .select(['id', 'parent_id', 'name', 'path', 'acl_id', 'row_version', 'created_at', 'updated_at'])
    .where('deleted_at', 'is', null);
}

function toFolder(r: FolderRow, names: string[], mask: number): Folder {
  return {
    id: r.id,
    name: r.name,
    parentId: r.parent_id,
    path: displayPath(names),
    createdAt: r.created_at.toISOString(),
    rights: toWireNames(folderRights(mask)),
    rowVersion: r.row_version,
  };
}
