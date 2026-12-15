import { Injectable } from '@nestjs/common';
import {
  ifMatchSatisfied,
  newId,
  type AclEntry,
  type AclEntryInput,
  type AdminFolderTree,
  type EffectiveRights,
  type NamedAcl,
  type ResourceAcl,
  type UpdateResourceAcl,
} from '@dms/contracts';
import { AclChanged, AclReassigned } from '@dms/contracts/events';
import { applyDocumentOverlays, effectiveMask, folderRights, principalSet, type AclEntry as DomainAclEntry, type PrincipalType } from '@dms/domain/acl';
import { PRESETS, Rights, fromWireNames, presetOf, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AclCache } from '../iam/acl-cache.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { PrincipalDirectory } from '../iam/principal-directory.service.js';
import { PrincipalsService, type PrincipalKey } from '../iam/principals.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { dropOrphanAcl, repointInheritingSubtree } from './acl-inheritance.js';
import { DocumentAccessService } from './document-access.service.js';
import { folderDisplayPaths } from './documents.service.js';
import { FolderAccess } from './folder-access.js';
import { isUniqueViolation } from './folders.service.js';

export type AclResourceKind = 'folder' | 'document';

const NIL = '00000000-0000-0000-0000-000000000000';
/** `GET /admin/folders` returns at most this many folders (`truncated` beyond). */
export const ADMIN_TREE_LIMIT = 5000;

interface Target {
  kind: AclResourceKind;
  id: string;
  name: string;
  aclId: string;
  inherited: boolean;
  /** Folder: its own path. Document: its folder's path. */
  path: string;
  isRoot: boolean;
  /** The ACL a restore of inheritance would point at (null for the root). */
  parentAclId: string | null;
  mask: number;
  rowVersion: number;
}

interface AclRow {
  id: string;
  name: string | null;
  row_version: number;
  updated_at: Date;
}

/**
 * ACL API (T2.04): read and edit the ACL of a folder or document, break/restore inheritance through the ltree
 * subtree, named (shared) ACLs and effective rights. All single-resource access goes through FolderAccess /
 * DocumentAccessService; writes emit `acl.changed` / `acl.reassigned`, audit `acl.changed` and flush the ACL
 * caches of the tenant (NOTIFY acl_cache).
 */
@Injectable()
export class ResourceAclService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly folders: FolderAccess,
    private readonly documents: DocumentAccessService,
    private readonly authz: AuthorizationService,
    private readonly principals: PrincipalsService,
    private readonly directory: PrincipalDirectory,
    private readonly cache: AclCache,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  get(kind: AclResourceKind, id: string): Promise<ResourceAcl> {
    return this.db.read(async (trx) => this.view(trx, await this.target(trx, kind, id, Rights.READ_META)));
  }

  async update(kind: AclResourceKind, id: string, ifMatch: string | undefined, body: UpdateResourceAcl): Promise<ResourceAcl> {
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const t = await this.target(trx, kind, id, Rights.MANAGE_ACL, true);
      const acl = await aclRow(trx, t.aclId);
      const ok = ifMatchSatisfied(ifMatch, acl.row_version);
      if (ok === 'missing') throw new AppError('PRECONDITION_REQUIRED', 'Send If-Match with the ACL ETag');
      if (!ok) throw new AppError('VERSION_CONFLICT', 'The permissions changed since you loaded them', { currentRowVersion: acl.row_version });
      const before = await this.entries(trx, t.aclId);

      if (body.inherit) {
        if (t.isRoot || !t.parentAclId) throw new AppError('CONFLICT', 'The root folder has no parent to inherit from');
        if (t.inherited) return this.view(trx, t);
        await this.reassign(trx, t, t.parentAclId, true, 'restore_inheritance');
        await dropOrphanAcl(trx, t.aclId);
      } else if (body.aclId) {
        const named = await trx.selectFrom('acl').select(['id', 'name']).where('id', '=', body.aclId).executeTakeFirst();
        if (!named?.name || named.id === (await rootAclId(trx))) throw new AppError('VALIDATION_FAILED', 'aclId must be a named ACL', { errors: [{ path: 'aclId', message: 'not a named ACL' }] });
        if (named.id === t.aclId && !t.inherited) return this.view(trx, t);
        await this.reassign(trx, t, named.id, false, 'named_acl');
        if (!t.inherited) await dropOrphanAcl(trx, t.aclId);
      } else if (!body.entries) {
        if (!t.inherited) return this.view(trx, t);
        const copy = await this.newAcl(trx, before.map((e) => ({ principalType: e.principalType, principalId: e.principalId, mask: e.allowMask })), acl.row_version + 1);
        await this.reassign(trx, t, copy, false, 'break_inheritance');
      } else {
        const entries = await this.validateEntries(trx, body.entries);
        const ownPrivate = !t.inherited && (acl.name === null || t.isRoot);
        if (ownPrivate) {
          await trx.deleteFrom('acl_entry').where('acl_id', '=', t.aclId).execute();
          await insertEntries(trx, t.aclId, entries);
          const r = await trx.updateTable('acl').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', t.aclId).returning('row_version').executeTakeFirstOrThrow();
          await this.outbox.emit(trx, AclChanged, { aggregateId: t.aclId, payload: { aclId: t.aclId, rowVersion: r.row_version } });
        } else {
          const fresh = await this.newAcl(trx, entries, acl.row_version + 1);
          await this.reassign(trx, t, fresh, false, t.inherited ? 'break_inheritance' : 'named_acl');
        }
      }

      // The caller may have given away their own access: reload without an access check.
      const after = await this.reload(trx, kind, id);
      const afterEntries = await this.entries(trx, after.aclId);
      await this.audit.record(trx, {
        action: 'acl.changed',
        resourceType: kind,
        resourceId: id,
        documentId: kind === 'document' ? id : null,
        details: {
          name: t.name,
          inherit: body.inherit,
          fromAclId: t.aclId,
          toAclId: after.aclId,
          before: summarize(before),
          after: summarize(afterEntries),
        },
      });
      await this.cache.notify(trx, tenantId, null);
      return this.view(trx, after);
    });
  }

  /** `GET …/effective-rights`: the caller's rights, or (MANAGE_ACL) another principal's. */
  async effectiveRights(kind: AclResourceKind, id: string, q: { principalType?: PrincipalType | undefined; principalId?: string | undefined }): Promise<EffectiveRights> {
    const me = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const self = !q.principalType || (q.principalType === 'user' && (q.principalId ?? me.userId) === me.userId);
      const t = await this.target(trx, kind, id, self ? Rights.READ_META : Rights.MANAGE_ACL);
      const type: PrincipalType = q.principalType ?? 'user';
      const pid = type === 'everyone' ? null : (q.principalId ?? me.userId);
      if (type !== 'everyone' && !pid) throw new AppError('VALIDATION_FAILED', 'principalId is required');
      if ((await this.principals.missing(trx, [{ type, id: pid }])).length) throw new AppError('NOT_FOUND', 'Principal not found');
      const principal = (await this.principals.resolve(trx, [{ type, id: pid }])).get(PrincipalsService.key({ type, id: pid }))!;
      let ps = principalSet(NIL);
      if (type === 'user') {
        const attrs = await this.directory.load(trx, this.ctx.requireTenant().id, pid!);
        ps = principalSet(pid!, attrs?.groupIds ?? [], attrs?.roleIds ?? []);
      } else if (type === 'group') ps = principalSet(NIL, [pid!]);
      else if (type === 'role') ps = principalSet(NIL, [], [pid!]);
      const entries = await this.entries(trx, t.aclId);
      const aclMask = effectiveMask(entries, ps);
      let mask = kind === 'folder' ? folderRights(aclMask) : aclMask;
      if (kind === 'document' && type === 'user') {
        const doc = await trx
          .selectFrom('document as d')
          .leftJoin('document_lock as l', (j) => j.onRef('l.document_id', '=', 'd.id').on('l.expires_at', '>', sql<Date>`now()`))
          .select(['d.status', 'd.created_by', 'd.legal_hold', 'l.locked_by'])
          .where('d.id', '=', id)
          .executeTakeFirstOrThrow();
        mask = applyDocumentOverlays(aclMask, { status: doc.status, createdBy: doc.created_by, legalHold: doc.legal_hold, lockedBy: doc.locked_by, userId: pid! });
      }
      return { principal, rights: toWireNames(mask), aclRights: toWireNames(aclMask) };
    });
  }

  // ---- named ACLs ----

  listNamed(): Promise<{ items: NamedAcl[] }> {
    return this.db.read(async (trx) => {
      const root = await rootAclId(trx);
      const rows = await trx
        .selectFrom('acl')
        .select(['id', 'name', 'row_version', 'updated_at'])
        .where('name', 'is not', null)
        .where('id', '<>', root)
        .orderBy(sql`lower(name)`)
        .execute();
      return { items: await Promise.all(rows.map((r) => this.namedView(trx, r))) };
    });
  }

  getNamed(id: string): Promise<NamedAcl> {
    return this.db.read(async (trx) => {
      const r = await trx.selectFrom('acl').select(['id', 'name', 'row_version', 'updated_at']).where('id', '=', id).where('name', 'is not', null).where('id', '<>', await rootAclId(trx)).executeTakeFirst();
      if (!r) throw new AppError('NOT_FOUND', 'Named ACL not found');
      return this.namedView(trx, r);
    });
  }

  async createNamed(input: { name: string; entries: AclEntryInput[] }): Promise<NamedAcl> {
    await this.authz.requirePermission('admin.acls', { type: 'acl' });
    try {
      return await this.db.tx(async (trx) => {
        const entries = await this.validateEntries(trx, input.entries, false);
        const id = newId();
        await trx.insertInto('acl').values({ tenant_id: sql<string>`app_current_tenant()`, id, name: input.name.trim() }).execute();
        await insertEntries(trx, id, entries);
        await this.audit.record(trx, { action: 'acl.named_created', resourceType: 'acl', resourceId: id, details: { name: input.name.trim(), entries: entries.length } });
        const r = await aclRow(trx, id);
        return this.namedView(trx, r);
      });
    } catch (e) {
      if (isAclNameConflict(e)) throw new AppError('NAME_CONFLICT', `An ACL named "${input.name}" already exists`);
      throw e;
    }
  }

  async updateNamed(id: string, ifMatch: string | undefined, input: { name?: string | undefined; entries?: AclEntryInput[] | undefined }): Promise<NamedAcl> {
    await this.authz.requirePermission('admin.acls', { type: 'acl', id });
    const tenantId = this.ctx.requireTenant().id;
    try {
      return await this.db.tx(async (trx) => {
        const r = await trx
          .selectFrom('acl')
          .select(['id', 'name', 'row_version', 'updated_at'])
          .where('id', '=', id)
          .where('name', 'is not', null)
          .where('id', '<>', await rootAclId(trx))
          .forUpdate()
          .executeTakeFirst();
        if (!r) throw new AppError('NOT_FOUND', 'Named ACL not found');
        const ok = ifMatchSatisfied(ifMatch, r.row_version);
        if (ok === 'missing') throw new AppError('PRECONDITION_REQUIRED', 'Send If-Match with the ACL ETag');
        if (!ok) throw new AppError('VERSION_CONFLICT', 'The ACL changed since you loaded it', { currentRowVersion: r.row_version });
        if (input.entries) {
          const entries = await this.validateEntries(trx, input.entries, false);
          await trx.deleteFrom('acl_entry').where('acl_id', '=', id).execute();
          await insertEntries(trx, id, entries);
        }
        const updated = await trx
          .updateTable('acl')
          .set({ ...(input.name ? { name: input.name.trim() } : {}), row_version: sql<number>`row_version + 1` })
          .where('id', '=', id)
          .returning(['id', 'name', 'row_version', 'updated_at'])
          .executeTakeFirstOrThrow();
        await this.outbox.emit(trx, AclChanged, { aggregateId: id, payload: { aclId: id, rowVersion: updated.row_version } });
        await this.audit.record(trx, { action: 'acl.named_updated', resourceType: 'acl', resourceId: id, details: { name: updated.name, entriesChanged: !!input.entries } });
        await this.cache.notify(trx, tenantId, null);
        return this.namedView(trx, updated);
      });
    } catch (e) {
      if (isAclNameConflict(e)) throw new AppError('NAME_CONFLICT', `An ACL named "${input.name}" already exists`);
      throw e;
    }
  }

  // ---- admin folders (T5.08) ----

  /**
   * `GET /admin/folders` (admin.acls): every non-trashed folder, readable or not, with its ACL entries and whether
   * the caller can read it. Folders only: no document is listed.
   */
  async adminTree(): Promise<AdminFolderTree> {
    const principal = await this.authz.requirePermission('admin.acls', { type: 'folder' });
    return this.db.read(async (trx) => {
      const rows = await trx
        .selectFrom('folder')
        .select(['id', 'parent_id', 'name', 'path', 'acl_id', 'acl_inherited', sql<number>`nlevel(path)`.as('depth')])
        .where('deleted_at', 'is', null)
        .orderBy('path')
        .limit(ADMIN_TREE_LIMIT + 1)
        .execute();
      const truncated = rows.length > ADMIN_TREE_LIMIT;
      const folders = rows.slice(0, ADMIN_TREE_LIMIT);
      const aclIds = [...new Set(folders.map((f) => f.acl_id))];
      const [entryRows, acls, masks, paths] = await Promise.all([
        aclIds.length ? trx.selectFrom('acl_entry').select(['acl_id', 'principal_type', 'principal_id', 'allow_mask', 'deny_mask']).where('acl_id', 'in', aclIds).execute() : [],
        aclIds.length ? trx.selectFrom('acl').select(['id', 'name']).where('id', 'in', aclIds).execute() : [],
        this.authz.masksForAcls(trx, aclIds, this.authz.principalSetOf(principal)),
        folderDisplayPaths(trx, folders.map((f) => f.path)),
      ]);
      const names = await this.principals.resolve(trx, entryRows.map((e) => ({ type: e.principal_type as PrincipalType, id: e.principal_id })));
      const order: Record<PrincipalType, number> = { everyone: 0, role: 1, group: 2, user: 3 };
      const byAcl = new Map<string, AclEntry[]>();
      for (const e of entryRows) {
        const mask = e.allow_mask & ~e.deny_mask;
        const list = byAcl.get(e.acl_id) ?? [];
        list.push({ principal: names.get(PrincipalsService.key({ type: e.principal_type as PrincipalType, id: e.principal_id }))!, rights: toWireNames(mask), preset: presetOf(mask) });
        byAcl.set(e.acl_id, list);
      }
      for (const list of byAcl.values()) list.sort((a, b) => order[a.principal.type] - order[b.principal.type] || a.principal.displayName.localeCompare(b.principal.displayName));
      const aclNames = new Map(acls.map((a) => [a.id, a.name]));
      return {
        items: folders.map((f) => ({
          id: f.id,
          parentId: f.parent_id,
          name: f.name,
          path: paths.get(f.path) ?? '/',
          depth: Number(f.depth),
          aclId: f.acl_id,
          aclName: f.parent_id && !f.acl_inherited ? (aclNames.get(f.acl_id) ?? null) : null,
          inherited: f.parent_id ? f.acl_inherited : false,
          entries: byAcl.get(f.acl_id) ?? [],
          adminCanRead: ((masks.get(f.acl_id) ?? 0) & Rights.READ_META) !== 0,
          callerRights: toWireNames(masks.get(f.acl_id) ?? 0),
        })),
        truncated,
      };
    });
  }

  /**
   * `POST /admin/folders/{id}/take-ownership` (admin.acls, reason required): give the Administrator role Owner on
   * the folder. Its own private ACL is edited in place; an inherited or named ACL is copied first (breaking
   * inheritance, the subtree that inherits follows). High-severity audit; ACL caches flushed.
   */
  async takeOwnership(folderId: string, reason: string): Promise<ResourceAcl> {
    await this.authz.requirePermission('admin.acls', { type: 'folder', id: folderId });
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const exists = await trx.selectFrom('folder').select('id').where('id', '=', folderId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst();
      if (!exists) throw new AppError('NOT_FOUND', 'Folder not found');
      const t = await this.reload(trx, 'folder', folderId);
      const adminRole = await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirst();
      if (!adminRole) throw new AppError('CONFLICT', 'The Administrator role does not exist');
      const acl = await aclRow(trx, t.aclId);
      const before = await this.entries(trx, t.aclId);
      const owner = PRESETS.owner;
      const current = before.find((e) => e.principalType === 'role' && e.principalId === adminRole.id);
      const already = current !== undefined && (current.allowMask & owner) === owner && (current.denyMask & owner) === 0;
      const merged = before.map((e) => ({ principalType: e.principalType, principalId: e.principalId, mask: e.allowMask & ~e.denyMask }));
      const i = merged.findIndex((e) => e.principalType === 'role' && e.principalId === adminRole.id);
      if (i >= 0) merged[i] = { ...merged[i]!, mask: merged[i]!.mask | owner };
      else merged.push({ principalType: 'role', principalId: adminRole.id, mask: owner });
      let mode: 'unchanged' | 'in_place' | 'copied' = 'unchanged';
      if (!already) {
        const ownPrivate = !t.inherited && (acl.name === null || t.isRoot);
        if (ownPrivate) {
          await trx.deleteFrom('acl_entry').where('acl_id', '=', t.aclId).execute();
          await insertEntries(trx, t.aclId, merged);
          const r = await trx.updateTable('acl').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', t.aclId).returning('row_version').executeTakeFirstOrThrow();
          await this.outbox.emit(trx, AclChanged, { aggregateId: t.aclId, payload: { aclId: t.aclId, rowVersion: r.row_version } });
          mode = 'in_place';
        } else {
          const fresh = await this.newAcl(trx, merged, acl.row_version + 1);
          await this.reassign(trx, t, fresh, false, t.inherited ? 'break_inheritance' : 'named_acl');
          mode = 'copied';
        }
      }
      const after = await this.reload(trx, 'folder', folderId);
      await this.audit.record(trx, {
        action: 'folder.ownership_taken',
        resourceType: 'folder',
        resourceId: folderId,
        details: {
          severity: 'high',
          reason,
          name: t.name,
          mode,
          fromAclId: t.aclId,
          toAclId: after.aclId,
          before: summarize(before),
          after: summarize(await this.entries(trx, after.aclId)),
        },
      });
      if (mode !== 'unchanged') await this.cache.notify(trx, tenantId, null);
      return this.view(trx, after);
    });
  }

  // ---- internals ----

  private async target(trx: Tx, kind: AclResourceKind, id: string, required: number, forUpdate = false): Promise<Target> {
    if (kind === 'folder') {
      const { folder: f, mask } = await this.folders.load(trx, id, required, { forUpdate });
      let parentAclId: string | null = null;
      if (f.parent_id) parentAclId = (await trx.selectFrom('folder').select('acl_id').where('id', '=', f.parent_id).executeTakeFirstOrThrow()).acl_id;
      return { kind, id, name: f.name, aclId: f.acl_id, inherited: f.parent_id ? f.acl_inherited : false, path: f.path, isRoot: !f.parent_id, parentAclId, mask, rowVersion: f.row_version };
    }
    const a = await this.documents.loadIn(trx, id, required, { forUpdate, version: 'none' });
    const folder = await trx.selectFrom('folder').select(['path', 'acl_id']).where('id', '=', a.document.folderId).executeTakeFirstOrThrow();
    return {
      kind,
      id,
      name: a.document.name,
      aclId: a.document.aclId,
      inherited: a.document.aclInherited,
      path: folder.path,
      isRoot: false,
      parentAclId: folder.acl_id,
      mask: a.mask,
      rowVersion: a.document.rowVersion,
    };
  }

  private async reload(trx: Tx, kind: AclResourceKind, id: string): Promise<Target> {
    const ps = this.authz.principalSetOf(this.ctx.requirePrincipal());
    if (kind === 'folder') {
      const f = await trx.selectFrom('folder').select(['id', 'name', 'acl_id', 'acl_inherited', 'path', 'parent_id', 'row_version']).where('id', '=', id).executeTakeFirstOrThrow();
      const parentAclId = f.parent_id ? (await trx.selectFrom('folder').select('acl_id').where('id', '=', f.parent_id).executeTakeFirstOrThrow()).acl_id : null;
      const mask = folderRights(await this.authz.maskForAcl(trx, f.acl_id, ps));
      return { kind, id, name: f.name, aclId: f.acl_id, inherited: f.parent_id ? f.acl_inherited : false, path: f.path, isRoot: !f.parent_id, parentAclId, mask, rowVersion: f.row_version };
    }
    const d = await trx
      .selectFrom('document as d')
      .innerJoin('folder as f', 'f.id', 'd.folder_id')
      .select(['d.name', 'd.acl_id', 'd.acl_inherited', 'd.row_version', 'f.path', 'f.acl_id as folder_acl_id'])
      .where('d.id', '=', id)
      .executeTakeFirstOrThrow();
    const mask = await this.authz.maskForAcl(trx, d.acl_id, ps);
    return { kind, id, name: d.name, aclId: d.acl_id, inherited: d.acl_inherited, path: d.path, isRoot: false, parentAclId: d.folder_acl_id, mask, rowVersion: d.row_version };
  }

  /** Point the resource (and, for folders, its inheriting subtree) at another ACL. */
  private async reassign(trx: Tx, t: Target, toAclId: string, inherited: boolean, reason: 'break_inheritance' | 'restore_inheritance' | 'named_acl'): Promise<void> {
    let folders = 0;
    let documents = 0;
    if (t.kind === 'folder') {
      await trx.updateTable('folder').set({ acl_id: toAclId, acl_inherited: inherited, row_version: sql<number>`row_version + 1` }).where('id', '=', t.id).execute();
      const r = await repointInheritingSubtree(trx, t.path, t.aclId, toAclId);
      folders = r.folders + 1;
      documents = r.documents;
    } else {
      await trx.updateTable('document').set({ acl_id: toAclId, acl_inherited: inherited, row_version: sql<number>`row_version + 1` }).where('id', '=', t.id).execute();
      documents = 1;
    }
    await this.outbox.emit(trx, AclReassigned, {
      aggregateId: toAclId,
      ...(t.kind === 'document' ? { documentId: t.id } : {}),
      payload: { resourceType: t.kind, resourceId: t.id, fromAclId: t.aclId, toAclId, reason, folders, documents },
    });
  }

  private async newAcl(trx: Tx, entries: { principalType: string; principalId: string | null; mask: number }[], rowVersion: number): Promise<string> {
    const id = newId();
    await trx.insertInto('acl').values({ tenant_id: sql<string>`app_current_tenant()`, id, name: null, row_version: rowVersion }).execute();
    await insertEntries(trx, id, entries);
    return id;
  }

  private async validateEntries(trx: Tx, input: AclEntryInput[], guardManage = true): Promise<{ principalType: PrincipalType; principalId: string | null; mask: number }[]> {
    const merged = new Map<string, { principalType: PrincipalType; principalId: string | null; mask: number }>();
    for (const e of input) {
      const key: PrincipalKey = { type: e.principalType, id: e.principalType === 'everyone' ? null : (e.principalId ?? null) };
      const k = PrincipalsService.key(key);
      const prev = merged.get(k);
      merged.set(k, { principalType: key.type, principalId: key.id, mask: (prev?.mask ?? 0) | fromWireNames(e.rights) });
    }
    const list = [...merged.values()];
    const missing = await this.principals.missing(trx, list.map((e) => ({ type: e.principalType, id: e.principalId })));
    if (missing.length) {
      throw new AppError('VALIDATION_FAILED', 'Unknown principal in the entries', {
        errors: missing.map((m) => ({ path: 'entries', message: `${m.type} ${m.id} does not exist` })),
      });
    }
    if (guardManage && !list.some((e) => (e.mask & Rights.MANAGE_ACL) !== 0)) {
      throw new AppError('VALIDATION_FAILED', 'At least one entry must keep the Manage permissions right', {
        errors: [{ path: 'entries', message: 'no entry grants manageAcl' }],
      });
    }
    return list;
  }

  private async entries(trx: Tx, aclId: string): Promise<DomainAclEntry[]> {
    const rows = await trx.selectFrom('acl_entry').select(['principal_type', 'principal_id', 'allow_mask', 'deny_mask']).where('acl_id', '=', aclId).execute();
    return rows.map((r) => ({ principalType: r.principal_type as PrincipalType, principalId: r.principal_id, allowMask: r.allow_mask, denyMask: r.deny_mask }));
  }

  private async entryViews(trx: Tx, aclId: string): Promise<AclEntry[]> {
    const entries = await this.entries(trx, aclId);
    const names = await this.principals.resolve(trx, entries.map((e) => ({ type: e.principalType, id: e.principalId })));
    const order: Record<PrincipalType, number> = { everyone: 0, role: 1, group: 2, user: 3 };
    return entries
      .map((e) => ({
        principal: names.get(PrincipalsService.key({ type: e.principalType, id: e.principalId }))!,
        rights: toWireNames(e.allowMask & ~e.denyMask),
        preset: presetOf(e.allowMask & ~e.denyMask),
      }))
      .sort((a, b) => order[a.principal.type] - order[b.principal.type] || a.principal.displayName.localeCompare(b.principal.displayName));
  }

  private async view(trx: Tx, t: Target): Promise<ResourceAcl> {
    const acl = await aclRow(trx, t.aclId);
    let inheritedFrom: ResourceAcl['inheritedFrom'] = null;
    if (t.inherited) {
      const src = await sql<{ id: string; name: string }>`
        select id, name from folder
         where path @> ${t.path}::ltree ${t.kind === 'folder' ? sql`and path <> ${t.path}::ltree` : sql``}
           and (not acl_inherited or parent_id is null)
         order by nlevel(path) desc limit 1`.execute(trx);
      const row = src.rows[0];
      if (row) inheritedFrom = { type: 'folder', id: row.id, name: row.name };
    }
    return {
      resource: { type: t.kind, id: t.id, name: t.name },
      aclId: t.aclId,
      aclName: t.inherited || t.isRoot ? null : acl.name,
      inherited: t.inherited,
      inheritedFrom,
      entries: await this.entryViews(trx, t.aclId),
      rights: toWireNames(t.mask),
      rowVersion: acl.row_version,
    };
  }

  private async namedView(trx: Tx, r: AclRow): Promise<NamedAcl> {
    const usage = await sql<{ folders: string; documents: string }>`
      select (select count(*) from folder where acl_id = ${r.id}::uuid and deleted_at is null) as folders,
             (select count(*) from document where acl_id = ${r.id}::uuid and deleted_at is null) as documents`.execute(trx);
    const u = usage.rows[0]!;
    return {
      id: r.id,
      name: r.name ?? '',
      entries: await this.entryViews(trx, r.id),
      usage: { folders: Number(u.folders), documents: Number(u.documents) },
      rowVersion: r.row_version,
      updatedAt: r.updated_at.toISOString(),
    };
  }
}

async function rootAclId(trx: Tx): Promise<string> {
  return (await trx.selectFrom('folder').select('acl_id').where('parent_id', 'is', null).executeTakeFirstOrThrow()).acl_id;
}

function isAclNameConflict(e: unknown): boolean {
  return isUniqueViolation(e, 'acl_name_uq') || isUniqueViolation(e, 'acl_name_ci_uq');
}

async function aclRow(trx: Tx, id: string): Promise<AclRow> {
  return trx.selectFrom('acl').select(['id', 'name', 'row_version', 'updated_at']).where('id', '=', id).executeTakeFirstOrThrow();
}

async function insertEntries(trx: Tx, aclId: string, entries: { principalType: string; principalId: string | null; mask: number }[]): Promise<void> {
  if (!entries.length) return;
  await trx
    .insertInto('acl_entry')
    .values(
      entries.map((e) => ({
        tenant_id: sql<string>`app_current_tenant()`,
        id: newId(),
        acl_id: aclId,
        principal_type: e.principalType,
        principal_id: e.principalId,
        allow_mask: e.mask,
      })),
    )
    .execute();
}

function summarize(entries: DomainAclEntry[]): string[] {
  return entries.map((e) => `${e.principalType}:${e.principalId ?? '*'}=${toWireNames(e.allowMask).join('+')}`).sort();
}
