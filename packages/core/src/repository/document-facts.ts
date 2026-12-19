import type { Tx } from '@dms/db';

/**
 * The three placement facts the auto-filing pipeline needs about a document it already names (a job or a review item):
 * folder, ACL and template. Read inside the tenant transaction; the access check is the caller's (job ownership or the
 * reviewer's readable ACL ids). `forUpdate` locks the row before its metadata is rewritten.
 */
export interface DocumentFacts {
  folderId: string;
  aclId: string;
  templateId: string | null;
}

export async function documentFacts(trx: Tx, documentId: string, opts: { forUpdate?: boolean } = {}): Promise<DocumentFacts | null> {
  let q = trx.selectFrom('document').select(['folder_id', 'acl_id', 'template_id']).where('id', '=', documentId);
  if (opts.forUpdate) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r ? { folderId: r.folder_id, aclId: r.acl_id, templateId: r.template_id } : null;
}
