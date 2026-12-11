import { Injectable } from '@nestjs/common';
import { permissionsOf, type Permission } from '@dms/domain/iam';
import type { Tx } from '@dms/db';
import { AclCache } from './acl-cache.js';

export interface PrincipalAttributes {
  status: 'active' | 'disabled';
  groups: { id: string; name: string }[];
  roles: { id: string; key: string; name: string }[];
  groupIds: string[];
  roleIds: string[];
  permissions: Permission[];
}

/**
 * P(u) attributes (T2.03): status, groups, roles and permissions of a user, read in the caller's tenant
 * transaction and cached 60 s per `tenant:<id>:user:<id>` ({@link AclCache}, NOTIFY-invalidated).
 */
@Injectable()
export class PrincipalDirectory {
  constructor(private readonly cache: AclCache) {}

  async load(trx: Tx, tenantId: string, userId: string): Promise<PrincipalAttributes | null> {
    const key = AclCache.userKey(tenantId, userId);
    const hit = this.cache.get<PrincipalAttributes | null>(key);
    if (hit !== undefined) return hit;
    const user = await trx.selectFrom('user').select('status').where('id', '=', userId).executeTakeFirst();
    if (!user) return null;
    const groups = await trx
      .selectFrom('group_member as m')
      .innerJoin('group as g', 'g.id', 'm.group_id')
      .select(['g.id', 'g.name'])
      .where('m.user_id', '=', userId)
      .orderBy('g.name')
      .execute();
    const roles = await trx
      .selectFrom('user_role as ur')
      .innerJoin('role as r', 'r.id', 'ur.role_id')
      .select(['r.id', 'r.key', 'r.name', 'r.permissions'])
      .where('ur.user_id', '=', userId)
      .orderBy('r.key')
      .execute();
    const value: PrincipalAttributes = {
      status: user.status === 'disabled' ? 'disabled' : 'active',
      groups: groups.map((g) => ({ id: g.id, name: g.name })),
      roles: roles.map((r) => ({ id: r.id, key: r.key, name: r.name })),
      groupIds: groups.map((g) => g.id),
      roleIds: roles.map((r) => r.id),
      permissions: permissionsOf(roles),
    };
    this.cache.set(key, value);
    return value;
  }
}
