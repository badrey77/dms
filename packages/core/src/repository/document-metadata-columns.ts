import { sql, type Tx } from '@dms/db';

/**
 * The metadata columns of `document` (migration 0018: template_id, metadata_version, metadata_updated_at/_by).
 * The metadata context reaches them through these helpers, so repository tables stay inside the repository context
 * (T1.02). Callers load the document with {@link DocumentAccessService} first: these do no access checks.
 */

/** Sets the document's template (null = none). */
export async function setDocumentTemplate(trx: Tx, documentId: string, templateId: string | null): Promise<void> {
  await trx.updateTable('document').set({ template_id: templateId }).where('id', '=', documentId).execute();
}

/** Bumps the metadata version (the metadata ETag) and stamps who/when; returns the new version. */
export async function bumpMetadataVersion(trx: Tx, documentId: string, userId: string): Promise<number> {
  const r = await trx
    .updateTable('document')
    .set({ metadata_version: sql<number>`metadata_version + 1`, metadata_updated_at: sql<Date>`now()`, metadata_updated_by: userId })
    .where('id', '=', documentId)
    .returning('metadata_version')
    .executeTakeFirstOrThrow();
  return r.metadata_version;
}

/** When and by whom the metadata was last changed. */
export async function metadataStamp(trx: Tx, documentId: string): Promise<{ updatedAt: Date | null; updatedBy: string | null }> {
  const r = await trx
    .selectFrom('document')
    .select(['metadata_updated_at', 'metadata_updated_by'])
    .where('id', '=', documentId)
    .executeTakeFirstOrThrow();
  return { updatedAt: r.metadata_updated_at, updatedBy: r.metadata_updated_by };
}

/** Whether any document (trashed ones included) uses the template. */
export async function templateUsedByDocuments(trx: Tx, templateId: string): Promise<boolean> {
  return !!(await trx.selectFrom('document').select('id').where('template_id', '=', templateId).limit(1).executeTakeFirst());
}
