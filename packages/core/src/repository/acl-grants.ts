import { newId } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { PrincipalSet } from '@dms/domain/acl';
import { Rights } from '@dms/domain/rights';
import type { RawBuilder, SqlBool } from 'kysely';

/** What a workflow task grants its assignee on the document: read the metadata and the content (T13.03). */
export const WORKFLOW_GRANT_RIGHTS = Rights.READ_META | Rights.READ_CONTENT;

export interface GrantPrincipal {
  type: 'user' | 'group' | 'role';
  id: string;
}

/** SQL: the grant's principal is in `ps` (the user, one of its groups or roles). */
function grantMatch(ps: PrincipalSet): RawBuilder<SqlBool> {
  return sql<SqlBool>`((g.principal_type = 'user' and g.principal_id = ${ps.userId}::uuid)
    or (g.principal_type = 'group' and g.principal_id = any(${sql.val([...ps.groupIds])}::uuid[]))
    or (g.principal_type = 'role' and g.principal_id = any(${sql.val([...ps.roleIds])}::uuid[])))`;
}

/** Rights `ps` holds on one document through active workflow grants (0 when none). Direct access only: not used by search. */
export async function grantMask(trx: Tx, documentId: string, ps: PrincipalSet): Promise<number> {
  const r = await sql<{ m: number | null }>`select coalesce(bit_or(g.rights), 0)::int as m from acl_grant g
    where g.document_id = ${documentId}::uuid and g.revoked_at is null and ${grantMatch(ps)}`.execute(trx);
  return r.rows[0]?.m ?? 0;
}

/** SQL predicate for task lists: an active grant of `ps` exists on the document `documentRef` (e.g. `d.id`). */
export function hasActiveGrant(ps: PrincipalSet, documentRef: string): RawBuilder<SqlBool> {
  return sql<SqlBool>`exists (select 1 from acl_grant g where g.document_id = ${sql.ref(documentRef)} and g.revoked_at is null and ${grantMatch(ps)})`;
}

/** Grants `principal` read rights on the document while task `taskId` is open (idempotent per task and principal). */
export async function grantForTask(trx: Tx, documentId: string, taskId: string, principal: GrantPrincipal): Promise<void> {
  const existing = await trx
    .selectFrom('acl_grant')
    .select('id')
    .where('source_id', '=', taskId)
    .where('principal_type', '=', principal.type)
    .where('principal_id', '=', principal.id)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  if (existing) return;
  await trx
    .insertInto('acl_grant')
    .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), document_id: documentId, principal_type: principal.type, principal_id: principal.id, rights: WORKFLOW_GRANT_RIGHTS, source_id: taskId })
    .execute();
}

/** Revokes the grants of a task (all, or just one principal's). Returns how many were revoked. */
export async function revokeForTask(trx: Tx, taskId: string, principal?: GrantPrincipal): Promise<number> {
  let q = trx.updateTable('acl_grant').set({ revoked_at: sql<Date>`now()` }).where('source_id', '=', taskId).where('revoked_at', 'is', null);
  if (principal) q = q.where('principal_type', '=', principal.type).where('principal_id', '=', principal.id);
  const r = await q.executeTakeFirst();
  return Number(r.numUpdatedRows);
}
