import { Injectable } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { MembershipChanged } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../platform/outbox.service.js';
import { AclCache } from './acl-cache.js';

/** Claim values that are kept: non-empty, at most 200 chars, at most 200 of them. Keycloak paths lose the `/`. */
export function normalizeClaimGroups(groups: readonly string[]): string[] {
  const out = new Set<string>();
  for (const g of groups) {
    const v = g.trim().replace(/^\/+/, '');
    if (v && v.length <= 200) out.add(v);
    if (out.size >= 200) break;
  }
  return [...out].sort();
}

/**
 * Group sync from claims (T2.02, D-08): at login, session refresh and bearer (re)load, the `groups` claim decides
 * the user's memberships in `idp` groups (created on first sight, `external_id` = claim value). Local groups are
 * never touched. Also the bootstrap admin (D-39 step 5): the tenant's admin email gets the `admin` role.
 */
@Injectable()
export class GroupSyncService {
  constructor(
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly cache: AclCache,
  ) {}

  /** Returns whether memberships changed. Runs in the caller's tenant transaction. */
  async syncFromClaims(trx: Tx, tenantId: string, userId: string, claimGroups: readonly string[]): Promise<boolean> {
    const wanted = normalizeClaimGroups(claimGroups);
    const groupIds: string[] = [];
    for (const name of wanted) {
      let g = await trx.selectFrom('group').select('id').where('source', '=', 'idp').where('external_id', '=', name).executeTakeFirst();
      if (!g) {
        // A local group with the same name keeps its name; the idp group gets a suffixed one.
        const taken = await trx
          .selectFrom('group')
          .select('id')
          .where((eb) => eb(eb.fn('lower', [eb.ref('name')]), '=', name.toLowerCase()))
          .executeTakeFirst();
        g = await trx
          .insertInto('group')
          .values({ tenant_id: tenantId, id: newId(), name: taken ? `${name} (idp)` : name, source: 'idp', external_id: name })
          .onConflict((oc) => oc.columns(['tenant_id', 'source', 'external_id']).where('external_id', 'is not', null).doUpdateSet({ updated_at: sql`now()` }))
          .returning('id')
          .executeTakeFirstOrThrow();
      }
      groupIds.push(g.id);
    }
    const current = await trx
      .selectFrom('group_member as m')
      .innerJoin('group as g', 'g.id', 'm.group_id')
      .select('m.group_id')
      .where('m.user_id', '=', userId)
      .where('g.source', '=', 'idp')
      .execute();
    const have = new Set(current.map((c) => c.group_id));
    const added = groupIds.filter((id) => !have.has(id));
    const removed = [...have].filter((id) => !groupIds.includes(id));
    if (!added.length && !removed.length) return false;
    if (added.length) {
      await trx
        .insertInto('group_member')
        .values(added.map((group_id) => ({ tenant_id: tenantId, id: newId(), group_id, user_id: userId })))
        .onConflict((oc) => oc.columns(['tenant_id', 'group_id', 'user_id']).doNothing())
        .execute();
    }
    if (removed.length) await trx.deleteFrom('group_member').where('user_id', '=', userId).where('group_id', 'in', removed).execute();
    const actor = { type: 'system' as const, id: null };
    await this.audit.record(trx, { action: 'user.groups_synced', resourceType: 'user', resourceId: userId, details: { claim: wanted, added, removed }, actor });
    await this.outbox.emit(trx, MembershipChanged, {
      aggregateId: userId,
      payload: { userId, source: 'idp_claims', addedGroupIds: added, removedGroupIds: removed, addedRoleIds: [], removedRoleIds: [] },
      actor,
    });
    await this.cache.notify(trx, tenantId, userId);
    return true;
  }

  /**
   * D-39 step 5 (dev subset): the user whose email is the tenant's admin email gets the `admin` role when no
   * active user holds it. Returns whether the role was granted.
   */
  async ensureBootstrapAdmin(trx: Tx, tenantId: string, user: { id: string; email: string | null }, adminEmail: string | null | undefined): Promise<boolean> {
    if (!adminEmail || !user.email || user.email.toLowerCase() !== adminEmail.toLowerCase()) return false;
    const admin = await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirst();
    if (!admin) return false;
    const holder = await trx
      .selectFrom('user_role as ur')
      .innerJoin('user as u', 'u.id', 'ur.user_id')
      .select('ur.user_id')
      .where('ur.role_id', '=', admin.id)
      .where('u.status', '=', 'active')
      .executeTakeFirst();
    if (holder) return false;
    await trx
      .insertInto('user_role')
      .values({ tenant_id: tenantId, id: newId(), user_id: user.id, role_id: admin.id })
      .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'role_id']).doNothing())
      .execute();
    const actor = { type: 'system' as const, id: null };
    await this.audit.record(trx, { action: 'user.roles_changed', resourceType: 'user', resourceId: user.id, details: { added: ['admin'], removed: [], reason: 'bootstrap_admin' }, actor });
    await this.outbox.emit(trx, MembershipChanged, {
      aggregateId: user.id,
      payload: { userId: user.id, source: 'admin', addedGroupIds: [], removedGroupIds: [], addedRoleIds: [admin.id], removedRoleIds: [] },
      actor,
    });
    await this.cache.notify(trx, tenantId, user.id);
    return true;
  }
}
