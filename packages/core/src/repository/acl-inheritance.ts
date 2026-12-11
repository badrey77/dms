import { sql, type Tx } from '@dms/db';

export interface RepointResult {
  folders: number;
  documents: number;
}

/**
 * Copy-on-break inheritance (CONC §2.1, T2.04/T2.06): after the subtree root at `rootPath` changed its effective ACL
 * from `fromAclId` to `toAclId`, every inheriting descendant that still shares `fromAclId` follows. Descendants
 * under a folder with its own ACL keep theirs. Documents follow their folder. One UPDATE per table (ltree `<@`).
 * The root folder itself is updated by the caller. Trashed folders are included, so a restore stays consistent.
 */
export async function repointInheritingSubtree(trx: Tx, rootPath: string, fromAclId: string, toAclId: string): Promise<RepointResult> {
  if (fromAclId === toAclId) return { folders: 0, documents: 0 };
  const f = await sql`
    update folder f set acl_id = ${toAclId}::uuid
     where f.path <@ ${rootPath}::ltree and f.path <> ${rootPath}::ltree
       and f.acl_inherited and f.acl_id = ${fromAclId}::uuid
       and not exists (
         select 1 from folder b
          where b.path <@ ${rootPath}::ltree and b.path <> ${rootPath}::ltree
            and not b.acl_inherited and f.path <@ b.path)`.execute(trx);
  const d = await sql`
    update document d set acl_id = f.acl_id
      from folder f
     where f.id = d.folder_id and f.tenant_id = d.tenant_id
       and f.path <@ ${rootPath}::ltree
       and d.acl_inherited and d.acl_id = ${fromAclId}::uuid and f.acl_id = ${toAclId}::uuid`.execute(trx);
  return { folders: Number(f.numAffectedRows ?? 0n), documents: Number(d.numAffectedRows ?? 0n) };
}

/** Delete a private (unnamed) ACL nobody points at any more (after restore inheritance or a named ACL switch). */
export async function dropOrphanAcl(trx: Tx, aclId: string): Promise<void> {
  await sql`
    delete from acl a
     where a.id = ${aclId}::uuid and a.name is null
       and not exists (select 1 from folder where acl_id = a.id)
       and not exists (select 1 from document where acl_id = a.id)`.execute(trx);
}
