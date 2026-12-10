import { Injectable } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import { effectiveMask, principalSet, type AclEntry, type PrincipalSet, type PrincipalType } from '@dms/domain/acl';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { Expression, RawBuilder, SqlBool } from 'kysely';

/**
 * Authorization v0 (T1.02, CONC §2.1). Principal set {user, everyone} (+ groups/roles once they exist, Phase 2).
 * Rights come from the effective ACL id stored on folders and documents; reads never walk the tree.
 */
@Injectable()
export class AuthorizationService {
  /** P(u). Phase 1: user + everyone (groupIds/roleIds stay empty until IAM lands in Phase 2). */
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
    const rows = await trx
      .selectFrom('acl_entry')
      .select('acl_id')
      .where(principalMatch(ps))
      .groupBy('acl_id')
      .having(sql<SqlBool>`(bit_or(allow_mask) & ~bit_or(deny_mask) & ${required}) = ${required}`)
      .execute();
    return rows.map((r) => r.acl_id);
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
