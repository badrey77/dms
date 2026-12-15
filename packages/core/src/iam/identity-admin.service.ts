import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  newId,
  type AdminUser,
  type CreateGroup,
  type CreateRole,
  type CursorPage,
  type Group,
  type GroupDetail,
  type Role,
  type UpdateGroup,
  type UpdateRole,
} from '@dms/contracts';
import { MembershipChanged, UserStatusChanged } from '@dms/contracts/events';
import { PERMISSIONS, PERMISSION_KEYS, isPermission, permissionsOf } from '@dms/domain/iam';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { AclCache } from './acl-cache.js';
import { AuthorizationService } from './authorization.service.js';

const NameCursor = z.object({ n: z.string(), id: z.uuid() });

function likePattern(q: string): string {
  return `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function isUnique(e: unknown, constraint: string): boolean {
  const err = e as { code?: string; constraint?: string };
  return err?.code === '23505' && err.constraint === constraint;
}

/**
 * Identity administration (T2.05): users (list, deactivate/reactivate, roles), local groups and members, roles.
 * `admin.users` for users and groups, `admin.roles` for role CRUD. Every change is audited, emits
 * `membership.changed` / `user.status_changed` and flushes the principal caches (NOTIFY acl_cache).
 */
@Injectable()
export class IdentityAdminService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly cache: AclCache,
  ) {}

  // ---- users ----

  async listUsers(q: { q?: string | undefined; status?: 'active' | 'disabled' | undefined; roleId?: string | undefined; groupId?: string | undefined; cursor?: string | undefined; limit: number }): Promise<CursorPage<AdminUser>> {
    await this.authz.requirePermission('admin.users', { type: 'user' });
    return this.db.read(async (trx) => {
      let query = trx
        .selectFrom('user as u')
        .select((eb) => ['u.id', eb.fn<string>('lower', [eb.ref('u.display_name')]).as('sort_key')])
        .orderBy((eb) => eb.fn('lower', [eb.ref('u.display_name')]))
        .orderBy('u.id')
        .limit(q.limit + 1);
      if (q.q) {
        const pat = likePattern(q.q);
        query = query.where(sql<SqlBool>`(lower(u.display_name) like ${pat} or lower(coalesce(u.email::text, '')) like ${pat})`);
      }
      if (q.status) query = query.where('u.status', '=', q.status);
      if (q.roleId) query = query.where((eb) => eb.exists(eb.selectFrom('user_role as ur').select('ur.id').whereRef('ur.user_id', '=', 'u.id').where('ur.role_id', '=', q.roleId!)));
      if (q.groupId) query = query.where((eb) => eb.exists(eb.selectFrom('group_member as m').select('m.id').whereRef('m.user_id', '=', 'u.id').where('m.group_id', '=', q.groupId!)));
      if (q.cursor) {
        const c = decodeCursor(q.cursor, NameCursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        query = query.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('u.display_name')]), eb.ref('u.id')), '>', eb.tuple(c.n, c.id)));
      }
      const rows = await query.execute();
      const page = rows.slice(0, q.limit);
      const users = await this.adminUsers(trx, page.map((r) => r.id));
      const last = page.at(-1);
      return { items: page.map((r) => users.get(r.id)!), nextCursor: rows.length > q.limit && last ? encodeCursor({ n: last.sort_key, id: last.id }) : null };
    });
  }

  async getUser(id: string): Promise<AdminUser> {
    await this.authz.requirePermission('admin.users', { type: 'user', id });
    return this.db.read(async (trx) => this.adminUser(trx, id));
  }

  async setUserStatus(id: string, status: 'active' | 'disabled', ifMatch: string | undefined): Promise<AdminUser> {
    const me = await this.authz.requirePermission('admin.users', { type: 'user', id });
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const u = await trx.selectFrom('user').select(['id', 'status', 'row_version']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw new AppError('NOT_FOUND', 'User not found');
      if (ifMatch && !ifMatchSatisfied(ifMatch, u.row_version)) throw new AppError('VERSION_CONFLICT', 'The user changed since you loaded it', { currentRowVersion: u.row_version });
      if (u.status === status) return this.adminUser(trx, id);
      if (status === 'disabled') {
        if (id === me.userId) throw new AppError('CONFLICT', 'You cannot deactivate your own account');
        await this.assertNotLastAdmin(trx, { userId: id });
      }
      await trx
        .updateTable('user')
        .set({
          status,
          deactivated_at: status === 'disabled' ? sql<Date>`now()` : null,
          deactivated_by: status === 'disabled' ? me.userId : null,
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, { action: 'user.status_changed', resourceType: 'user', resourceId: id, details: { from: u.status, to: status } });
      await this.outbox.emit(trx, UserStatusChanged, { aggregateId: id, payload: { userId: id, status } });
      await this.cache.notify(trx, tenantId, id);
      return this.adminUser(trx, id);
    });
  }

  async setUserRoles(id: string, roleIds: string[]): Promise<AdminUser> {
    await this.authz.requirePermission('admin.users', { type: 'user', id });
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const u = await trx.selectFrom('user').select('id').where('id', '=', id).forUpdate().executeTakeFirst();
      if (!u) throw new AppError('NOT_FOUND', 'User not found');
      const wanted = [...new Set(roleIds)];
      const roles = wanted.length ? await trx.selectFrom('role').select(['id', 'key']).where('id', 'in', wanted).execute() : [];
      if (roles.length !== wanted.length) {
        throw new AppError('VALIDATION_FAILED', 'Unknown role', { errors: [{ path: 'roleIds', message: 'one or more roles do not exist' }] });
      }
      const current = await trx.selectFrom('user_role').select('role_id').where('user_id', '=', id).execute();
      const have = new Set(current.map((c) => c.role_id));
      const added = wanted.filter((r) => !have.has(r));
      const removed = [...have].filter((r) => !wanted.includes(r));
      if (!added.length && !removed.length) return this.adminUser(trx, id);
      if (removed.length) {
        await this.assertNotLastAdmin(trx, { userId: id, removingRoleIds: removed });
        await trx.deleteFrom('user_role').where('user_id', '=', id).where('role_id', 'in', removed).execute();
      }
      if (added.length) {
        await trx
          .insertInto('user_role')
          .values(added.map((role_id) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), user_id: id, role_id, granted_by: this.ctx.requirePrincipal().userId })))
          .execute();
      }
      const keys = new Map((await trx.selectFrom('role').select(['id', 'key']).where('id', 'in', [...added, ...removed]).execute()).map((r) => [r.id, r.key]));
      await this.audit.record(trx, {
        action: 'user.roles_changed',
        resourceType: 'user',
        resourceId: id,
        details: { added: added.map((r) => keys.get(r)), removed: removed.map((r) => keys.get(r)) },
      });
      await this.outbox.emit(trx, MembershipChanged, {
        aggregateId: id,
        payload: { userId: id, source: 'admin', addedGroupIds: [], removedGroupIds: [], addedRoleIds: added, removedRoleIds: removed },
      });
      await this.cache.notify(trx, tenantId, id);
      return this.adminUser(trx, id);
    });
  }

  // ---- groups ----

  async listGroups(q: { q?: string | undefined; cursor?: string | undefined; limit: number }): Promise<CursorPage<Group>> {
    await this.authz.requirePermission('admin.users', { type: 'group' });
    return this.db.read(async (trx) => {
      let query = groupQuery(trx).orderBy((eb) => eb.fn('lower', [eb.ref('g.name')])).orderBy('g.id').limit(q.limit + 1);
      if (q.q) query = query.where(sql<SqlBool>`lower(g.name) like ${likePattern(q.q)}`);
      if (q.cursor) {
        const c = decodeCursor(q.cursor, NameCursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        query = query.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('g.name')]), eb.ref('g.id')), '>', eb.tuple(c.n, c.id)));
      }
      const rows = await query.execute();
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return { items: page.map(toGroup), nextCursor: rows.length > q.limit && last ? encodeCursor({ n: last.name.toLowerCase(), id: last.id }) : null };
    });
  }

  async getGroup(id: string): Promise<GroupDetail> {
    await this.authz.requirePermission('admin.users', { type: 'group', id });
    return this.db.read((trx) => this.groupDetail(trx, id));
  }

  async createGroup(input: CreateGroup): Promise<Group> {
    await this.authz.requirePermission('admin.users', { type: 'group' });
    try {
      return await this.db.tx(async (trx) => {
        const id = newId();
        await trx.insertInto('group').values({ tenant_id: sql<string>`app_current_tenant()`, id, name: input.name.trim(), description: input.description ?? null, source: 'local' }).execute();
        await this.audit.record(trx, { action: 'group.created', resourceType: 'group', resourceId: id, details: { name: input.name.trim() } });
        return toGroup(await groupQuery(trx).where('g.id', '=', id).executeTakeFirstOrThrow());
      });
    } catch (e) {
      if (isUnique(e, 'group_name_uq')) throw new AppError('NAME_CONFLICT', `A group named "${input.name}" already exists`);
      throw e;
    }
  }

  async updateGroup(id: string, input: UpdateGroup): Promise<Group> {
    await this.authz.requirePermission('admin.users', { type: 'group', id });
    try {
      return await this.db.tx(async (trx) => {
        await this.localGroup(trx, id);
        await trx
          .updateTable('group')
          .set({
            ...(input.name ? { name: input.name.trim() } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            row_version: sql<number>`row_version + 1`,
          })
          .where('id', '=', id)
          .execute();
        await this.audit.record(trx, { action: 'group.updated', resourceType: 'group', resourceId: id, details: { ...input } });
        return toGroup(await groupQuery(trx).where('g.id', '=', id).executeTakeFirstOrThrow());
      });
    } catch (e) {
      if (isUnique(e, 'group_name_uq')) throw new AppError('NAME_CONFLICT', `A group named "${input.name}" already exists`);
      throw e;
    }
  }

  async deleteGroup(id: string): Promise<void> {
    await this.authz.requirePermission('admin.users', { type: 'group', id });
    const tenantId = this.ctx.requireTenant().id;
    await this.db.tx(async (trx) => {
      const g = await this.localGroup(trx, id);
      const acls = await this.dropPrincipalEntries(trx, 'group', id);
      await trx.deleteFrom('group').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'group.deleted', resourceType: 'group', resourceId: id, details: { name: g.name, aclsChanged: acls } });
      await this.cache.notify(trx, tenantId, null);
    });
  }

  async setGroupMembers(id: string, userIds: string[]): Promise<GroupDetail> {
    await this.authz.requirePermission('admin.users', { type: 'group', id });
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      await this.localGroup(trx, id);
      const wanted = [...new Set(userIds)];
      const found = wanted.length ? await trx.selectFrom('user').select('id').where('id', 'in', wanted).execute() : [];
      if (found.length !== wanted.length) throw new AppError('VALIDATION_FAILED', 'Unknown user', { errors: [{ path: 'userIds', message: 'one or more users do not exist' }] });
      const current = (await trx.selectFrom('group_member').select('user_id').where('group_id', '=', id).execute()).map((r) => r.user_id);
      const added = wanted.filter((u) => !current.includes(u));
      const removed = current.filter((u) => !wanted.includes(u));
      if (removed.length) await trx.deleteFrom('group_member').where('group_id', '=', id).where('user_id', 'in', removed).execute();
      if (added.length) {
        await trx.insertInto('group_member').values(added.map((user_id) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), group_id: id, user_id }))).execute();
      }
      if (added.length || removed.length) {
        await trx.updateTable('group').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', id).execute();
        await this.audit.record(trx, { action: 'group.members_changed', resourceType: 'group', resourceId: id, details: { added, removed } });
        for (const u of [...added, ...removed]) {
          await this.outbox.emit(trx, MembershipChanged, {
            aggregateId: u,
            payload: { userId: u, source: 'admin', addedGroupIds: added.includes(u) ? [id] : [], removedGroupIds: removed.includes(u) ? [id] : [], addedRoleIds: [], removedRoleIds: [] },
          });
        }
        await this.cache.notify(trx, tenantId, null);
      }
      return this.groupDetail(trx, id);
    });
  }

  // ---- roles ----

  async listRoles(): Promise<{ items: Role[] }> {
    await this.authz.requireAnyPermission(['admin.users', 'admin.roles']);
    return this.db.read(async (trx) => ({ items: (await roleQuery(trx).orderBy('r.system', 'desc').orderBy('r.key').execute()).map(toRole) }));
  }

  async getRole(id: string): Promise<Role> {
    await this.authz.requireAnyPermission(['admin.users', 'admin.roles']);
    return this.db.read(async (trx) => {
      const r = await roleQuery(trx).where('r.id', '=', id).executeTakeFirst();
      if (!r) throw new AppError('NOT_FOUND', 'Role not found');
      return toRole(r);
    });
  }

  async createRole(input: CreateRole): Promise<Role> {
    await this.authz.requirePermission('admin.roles', { type: 'role' });
    const permissions = checkPermissions(input.permissions);
    try {
      return await this.db.tx(async (trx) => {
        const id = newId();
        await trx
          .insertInto('role')
          .values({ tenant_id: sql<string>`app_current_tenant()`, id, key: input.key, name: input.name.trim(), description: input.description ?? null, permissions, system: false })
          .execute();
        await this.audit.record(trx, { action: 'role.created', resourceType: 'role', resourceId: id, details: { key: input.key, permissions } });
        return toRole(await roleQuery(trx).where('r.id', '=', id).executeTakeFirstOrThrow());
      });
    } catch (e) {
      if (isUnique(e, 'role_tenant_id_key_key')) throw new AppError('NAME_CONFLICT', `A role with key "${input.key}" already exists`);
      throw e;
    }
  }

  async updateRole(id: string, input: UpdateRole, ifMatch: string | undefined): Promise<Role> {
    await this.authz.requirePermission('admin.roles', { type: 'role', id });
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const r = await trx.selectFrom('role').select(['id', 'system', 'row_version', 'permissions']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!r) throw new AppError('NOT_FOUND', 'Role not found');
      if (ifMatch && !ifMatchSatisfied(ifMatch, r.row_version)) throw new AppError('VERSION_CONFLICT', 'The role changed since you loaded it', { currentRowVersion: r.row_version });
      let permissions: string[] | undefined;
      if (input.permissions) {
        permissions = checkPermissions(input.permissions);
        if (r.system && permissions.join() !== permissionsOf([r]).join()) throw new AppError('CONFLICT', 'The permissions of a system role cannot change');
      }
      await trx
        .updateTable('role')
        .set({
          ...(input.name ? { name: input.name.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(permissions && !r.system ? { permissions } : {}),
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, { action: 'role.updated', resourceType: 'role', resourceId: id, details: { ...input } });
      await this.cache.notify(trx, tenantId, null);
      return toRole(await roleQuery(trx).where('r.id', '=', id).executeTakeFirstOrThrow());
    });
  }

  async deleteRole(id: string): Promise<void> {
    await this.authz.requirePermission('admin.roles', { type: 'role', id });
    const tenantId = this.ctx.requireTenant().id;
    await this.db.tx(async (trx) => {
      const r = await trx.selectFrom('role').select(['id', 'key', 'system']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!r) throw new AppError('NOT_FOUND', 'Role not found');
      if (r.system) throw new AppError('CONFLICT', 'System roles cannot be deleted');
      const acls = await this.dropPrincipalEntries(trx, 'role', id);
      await trx.deleteFrom('role').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'role.deleted', resourceType: 'role', resourceId: id, details: { key: r.key, aclsChanged: acls } });
      await this.cache.notify(trx, tenantId, null);
    });
  }

  permissions(): { items: { key: string; description: string }[] } {
    return { items: PERMISSION_KEYS.map((key) => ({ key, description: PERMISSIONS[key] })) };
  }

  // ---- internals ----

  /** The AdminUser DTO in an open transaction (invitations, T5.07). */
  adminUserIn(trx: Tx, id: string): Promise<AdminUser> {
    return this.adminUser(trx, id);
  }

  private async adminUser(trx: Tx, id: string): Promise<AdminUser> {
    const u = (await this.adminUsers(trx, [id])).get(id);
    if (!u) throw new AppError('NOT_FOUND', 'User not found');
    return u;
  }

  private async adminUsers(trx: Tx, ids: string[]): Promise<Map<string, AdminUser>> {
    const out = new Map<string, AdminUser>();
    if (!ids.length) return out;
    const users = await trx
      .selectFrom('user')
      .select(['id', 'display_name', 'email', 'status', 'last_login_at', 'created_at', 'deactivated_at', 'row_version'])
      .where('id', 'in', ids)
      .execute();
    const groups = await trx
      .selectFrom('group_member as m')
      .innerJoin('group as g', 'g.id', 'm.group_id')
      .select(['m.user_id', 'g.id', 'g.name', 'g.source'])
      .where('m.user_id', 'in', ids)
      .orderBy('g.name')
      .execute();
    const roles = await trx
      .selectFrom('user_role as ur')
      .innerJoin('role as r', 'r.id', 'ur.role_id')
      .select(['ur.user_id', 'r.id', 'r.key', 'r.name', 'r.permissions'])
      .where('ur.user_id', 'in', ids)
      .orderBy('r.key')
      .execute();
    for (const u of users) {
      const ur = roles.filter((r) => r.user_id === u.id);
      out.set(u.id, {
        id: u.id,
        displayName: u.display_name,
        email: u.email,
        status: u.status === 'disabled' ? 'disabled' : 'active',
        lastLoginAt: u.last_login_at?.toISOString() ?? null,
        createdAt: u.created_at.toISOString(),
        deactivatedAt: u.deactivated_at?.toISOString() ?? null,
        groups: groups.filter((g) => g.user_id === u.id).map((g) => ({ id: g.id, name: g.name, source: g.source as 'local' | 'idp' | 'scim' })),
        roles: ur.map((r) => ({ id: r.id, key: r.key, name: r.name })),
        permissions: permissionsOf(ur),
        rowVersion: u.row_version,
      });
    }
    return out;
  }

  /** At least one active user must keep the admin role. */
  private async assertNotLastAdmin(trx: Tx, change: { userId: string; removingRoleIds?: string[] }): Promise<void> {
    const admin = await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirst();
    if (!admin) return;
    if (change.removingRoleIds && !change.removingRoleIds.includes(admin.id)) return;
    const holders = await trx
      .selectFrom('user_role as ur')
      .innerJoin('user as u', 'u.id', 'ur.user_id')
      .select('u.id')
      .where('ur.role_id', '=', admin.id)
      .where('u.status', '=', 'active')
      .execute();
    if (holders.some((h) => h.id === change.userId) && holders.length === 1) {
      throw new AppError('CONFLICT', 'At least one active user must keep the admin role');
    }
  }

  private async localGroup(trx: Tx, id: string): Promise<{ id: string; name: string }> {
    const g = await trx.selectFrom('group').select(['id', 'name', 'source']).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!g) throw new AppError('NOT_FOUND', 'Group not found');
    if (g.source !== 'local') throw new AppError('CONFLICT', 'This group is managed by the identity provider');
    return g;
  }

  private async groupDetail(trx: Tx, id: string): Promise<GroupDetail> {
    const g = await groupQuery(trx).where('g.id', '=', id).executeTakeFirst();
    if (!g) throw new AppError('NOT_FOUND', 'Group not found');
    const members = await trx
      .selectFrom('group_member as m')
      .innerJoin('user as u', 'u.id', 'm.user_id')
      .select(['u.id', 'u.display_name', 'u.email', 'u.status'])
      .where('m.group_id', '=', id)
      .orderBy(sql`lower(u.display_name)`)
      .execute();
    return {
      ...toGroup(g),
      members: members.map((m) => ({ id: m.id, displayName: m.display_name, email: m.email, status: m.status === 'disabled' ? 'disabled' : 'active' })),
    };
  }

  /** Remove a deleted group's or role's ACL entries; bumps the touched ACLs. Returns how many ACLs changed. */
  private async dropPrincipalEntries(trx: Tx, type: 'group' | 'role', id: string): Promise<number> {
    const rows = await trx.deleteFrom('acl_entry').where('principal_type', '=', type).where('principal_id', '=', id).returning('acl_id').execute();
    const acls = [...new Set(rows.map((r) => r.acl_id))];
    if (acls.length) await trx.updateTable('acl').set({ row_version: sql<number>`row_version + 1` }).where('id', 'in', acls).execute();
    return acls.length;
  }
}

function checkPermissions(input: string[]): string[] {
  const unknown = input.filter((p) => !isPermission(p));
  if (unknown.length) {
    throw new AppError('VALIDATION_FAILED', `Unknown permission: ${unknown.join(', ')}`, { errors: unknown.map((p) => ({ path: 'permissions', message: `unknown permission ${p}` })) });
  }
  return PERMISSION_KEYS.filter((k) => input.includes(k));
}

function groupQuery(trx: Tx) {
  return trx
    .selectFrom('group as g')
    .select((eb) => [
      'g.id',
      'g.name',
      'g.description',
      'g.source',
      'g.external_id',
      'g.created_at',
      'g.row_version',
      eb.selectFrom('group_member as m').select((e) => e.fn.countAll<string>().as('n')).whereRef('m.group_id', '=', 'g.id').as('member_count'),
    ]);
}

function toGroup(g: { id: string; name: string; description: string | null; source: string; external_id: string | null; created_at: Date; row_version: number; member_count: string | null }): Group {
  return {
    id: g.id,
    name: g.name,
    description: g.description,
    source: g.source as Group['source'],
    externalId: g.external_id,
    memberCount: Number(g.member_count ?? 0),
    createdAt: g.created_at.toISOString(),
    rowVersion: g.row_version,
  };
}

function roleQuery(trx: Tx) {
  return trx
    .selectFrom('role as r')
    .select((eb) => [
      'r.id',
      'r.key',
      'r.name',
      'r.description',
      'r.permissions',
      'r.system',
      'r.row_version',
      eb.selectFrom('user_role as ur').select((e) => e.fn.countAll<string>().as('n')).whereRef('ur.role_id', '=', 'r.id').as('user_count'),
    ]);
}

function toRole(r: { id: string; key: string; name: string; description: string | null; permissions: string[]; system: boolean; row_version: number; user_count: string | null }): Role {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    permissions: r.permissions,
    system: r.system,
    userCount: Number(r.user_count ?? 0),
    rowVersion: r.row_version,
  };
}
