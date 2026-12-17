import type { Tx } from '@dms/db';

/** Where a document or folder sits and which ACL guards it: what the realtime notifier needs (T8.01). Repository tables stay in this directory. */
export async function documentPlacement(trx: Tx, id: string): Promise<{ folderId: string; aclId: string } | null> {
  const r = await trx.selectFrom('document').select(['folder_id', 'acl_id']).where('id', '=', id).executeTakeFirst();
  return r ? { folderId: r.folder_id, aclId: r.acl_id } : null;
}

export async function folderPlacement(trx: Tx, id: string): Promise<{ parentId: string | null; aclId: string } | null> {
  const r = await trx.selectFrom('folder').select(['parent_id', 'acl_id']).where('id', '=', id).executeTakeFirst();
  return r ? { parentId: r.parent_id, aclId: r.acl_id } : null;
}
