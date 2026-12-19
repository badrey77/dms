import { sql, type Tx } from '@dms/db';

/** Whether a live folder with this id exists (capture sources check their target; repository tables stay in this directory). */
export async function folderExists(trx: Tx, id: string): Promise<boolean> {
  return (await trx.selectFrom('folder').select('id').where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst()) !== undefined;
}

/** `/Finance/Inbox` (or `Finance/Inbox`) -> folder id, case-insensitive per segment; unknown paths are absent from the map (T10.20). */
export async function resolveFolderPaths(trx: Tx, paths: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = await trx.selectFrom('folder').select('id').where('parent_id', 'is', null).executeTakeFirst();
  if (!root) return out;
  const cache = new Map<string, string | null>([['', root.id]]);
  for (const p of new Set(paths)) {
    const segments = p.replaceAll('\\', '/').split('/').map((s) => s.trim()).filter(Boolean);
    let parent: string | null = root.id;
    let acc = '';
    for (const seg of segments) {
      acc = `${acc}/${seg.toLowerCase()}`;
      if (!cache.has(acc)) {
        const hit: { id: string } | undefined = parent
          ? await trx.selectFrom('folder').select('id').where('parent_id', '=', parent).where(sql<boolean>`lower(name) = ${seg.toLowerCase()}`).where('deleted_at', 'is', null).executeTakeFirst()
          : undefined;
        cache.set(acc, hit?.id ?? null);
      }
      parent = cache.get(acc) ?? null;
      if (!parent) break;
    }
    if (parent) out.set(p, parent);
  }
  return out;
}
