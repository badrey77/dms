import { Injectable } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import { effectiveMask, principalSet, principalSetKey, type AclEntry, type PrincipalSet, type PrincipalType } from '@dms/domain/acl';
import type { Permission } from '@dms/domain/iam';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { Expression, RawBuilder, SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { AclCache } from './acl-cache.js';

/**
 * Authorization v1 (T2.03, CONC §2.1, D-16, D-28). Principal set {user, groups, roles, everyone}: the principal's
 * groups and roles are loaded per request by `PrincipalDirectory` (cached 60 s). Rights come from the effective ACL
 * id stored on folders and documents; reads never walk the tree. System permissions are role-based and never
 * grant content.
 */
@Injectable()
export class AuthorizationService {
  constructor(
    private readonly cache: AclCache,
    private readonly ctx: RequestContext,
    private readonly audit: AuditService,
  ) {}

  /** P(u) = {user} ∪ groups ∪ roles ∪ {everyone}. */
  principalSetOf(p: Pick<Principal, 'userId'> & Partial<Pick<Principal, 'groupIds' | 'roleIds'>>): PrincipalSet {
    return principalSet(p.userId, p.groupIds ?? [], p.roleIds ?? []);
  }

  /** Base rights (before overlays) of `ps` on each ACL id: `OR(allow) & ~OR(deny)` of the matching entries. */
  async masksForAcls(trx: Tx, aclIds: readonly string[], ps: PrincipalSet): Promise<Map<string, number>> {
    const ids = [...new Set(aclIds)];
    const out = new Map<string, number>(ids.map((id) => [id, 0]));
    if (!ids.length) return out;
    const rows = await trx
      .selectFrom('acl_entry')
      .select(['acl_id', 'principal_type', 'principal_id', 'allow_mask', 'deny_mask'])
      .where(sql<SqlBool>`acl_id = any(${sql.val(ids)}::uuid[])`)
      .where(principalMatch(ps))
      .execute();
    const byAcl = new Map<string, AclEntry[]>();
    for (const r of rows) {
      const list = byAcl.get(r.acl_id) ?? [];
      list.push({ principalType: r.principal_type as PrincipalType, principalId: r.principal_id, allowMask: r.allow_mask, denyMask: r.deny_mask });
      byAcl.set(r.acl_id, list);
    }
    for (const [id, entries] of byAcl) out.set(id, effectiveMask(entries, ps));
    return out;
  }

  async maskForAcl(trx: Tx, aclId: string, ps: PrincipalSet): Promise<number> {
    return (await this.masksForAcls(trx, [aclId], ps)).get(aclId) ?? 0;
  }

  /**
   * `readable_acl_ids(u)`: the ACLs on which `ps` holds every bit of `required` (default READ_META). One indexed
   * query on `acl_entry`; lists add `where acl_id = any($readable)` through {@link aclFilter}.
   */
  async readableAclIds(trx: Tx, ps: PrincipalSet, required: number = Rights.READ_META): Promise<string[]> {
    const tenantId = this.ctx.tenant?.id;
    const key = tenantId ? AclCache.readableKey(tenantId, principalSetKey(ps), required) : null;
    const hit = key ? this.cache.get<string[]>(key) : undefined;
    if (hit) return hit;
    const rows = await trx
      .selectFrom('acl_entry')
      .select('acl_id')
      .where(principalMatch(ps))
      .groupBy('acl_id')
      .having(sql<SqlBool>`(bit_or(allow_mask) & ~bit_or(deny_mask) & ${required}) = ${required}`)
      .execute();
    const ids = rows.map((r) => r.acl_id);
    if (key) this.cache.set(key, ids);
    return ids;
  }

  /** System permission (D-16) of a principal; roles are already resolved on the principal. */
  hasPermission(principal: Pick<Principal, 'permissions'>, permission: Permission): boolean {
    // Reviewers (Phase 9) must see the documents waiting in review, which sit in a capture status.
    if (permission === 'capture.review' && principal.permissions.includes('review.process')) return true;
    return principal.permissions.includes(permission);
  }

  /** The request principal holds `permission`, else 403 PERMISSION_REQUIRED (the denial is audited). */
  async requirePermission(permission: Permission, resource: { type: string; id?: string | null } = { type: 'permission' }): Promise<Principal> {
    const principal = this.ctx.requirePrincipal();
    if (this.hasPermission(principal, permission)) return principal;
    await this.audit.recordDenied({ action: 'permission.denied', resourceType: resource.type, resourceId: resource.id ?? null, details: { permission } });
    throw new AppError('PERMISSION_REQUIRED', `This needs the ${permission} permission`, { permission });
  }

  /** Any of the permissions, else 403 PERMISSION_REQUIRED. */
  async requireAnyPermission(permissions: readonly Permission[]): Promise<Principal> {
    const principal = this.ctx.requirePrincipal();
    if (permissions.some((p) => this.hasPermission(principal, p))) return principal;
    await this.audit.recordDenied({ action: 'permission.denied', resourceType: 'permission', details: { permission: permissions.join('|') } });
    throw new AppError('PERMISSION_REQUIRED', `This needs one of: ${permissions.join(', ')}`, { permission: permissions });
  }
}

/** SQL: the entry's principal is in `ps`. */
function principalMatch(ps: PrincipalSet): RawBuilder<SqlBool> {
  return sql<SqlBool>`(principal_type = 'everyone'
    or (principal_type = 'user' and principal_id = ${ps.userId}::uuid)
    or (principal_type = 'group' and principal_id = any(${sql.val([...ps.groupIds])}::uuid[]))
    or (principal_type = 'role' and principal_id = any(${sql.val([...ps.roleIds])}::uuid[])))`;
}

/**
 * Kysely list filter (T1.02): `<column> = any(<readable acl ids>)`. List repositories take a Principal and apply
 * it; there is no unfiltered list method.
 */
export function aclFilter(column: string, readableAclIds: readonly string[]): Expression<SqlBool> {
  return sql<SqlBool>`${sql.ref(column)} = any(${sql.val([...readableAclIds])}::uuid[])`;
}
