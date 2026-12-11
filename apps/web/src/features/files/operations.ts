import { ApiError, etagOf, getDocumentWithEtag, getFolderWithEtag, moveItem, trashItem, type FolderChildItem, type FolderChildrenPage } from '@dms/api-client';
import { useToast } from '@dms/ui';
import { useQueryClient, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';

/** An item to move or delete: a grid row or the document open in the viewer. */
export type OpItem = Pick<FolderChildItem, 'id' | 'kind' | 'name'> & { rowVersion?: number | null };

export type OpKind = 'move' | 'trash';

/** Specific messages for 403 / 409 (T2.41); anything else falls back to the generic problem text. */
export function operationMessage(op: OpKind, error: unknown, name: string, t: TFunction, target?: string): string {
  if (error instanceof ApiError) {
    const key = error.status === 403 ? 'FORBIDDEN' : error.status === 404 ? 'NOT_FOUND' : error.code;
    const text = t(`ops.${op}.${key}`, { name, target, defaultValue: '' });
    if (text) return text;
  }
  return problemMessage(error, t);
}

type Snapshot = Array<[QueryKey, unknown]>;

/** Removes `ids` from every cached children list of `folderId` (grid pages and tree lists). Returns the snapshot. */
function removeFromLists(qc: QueryClient, folderId: string, ids: Set<string>): Snapshot {
  const filter = { queryKey: [`/api/v1/folders/${folderId}/children`] };
  const snapshot = qc.getQueriesData(filter);
  qc.setQueriesData(filter, (old: unknown) => {
    if (!old || typeof old !== 'object') return old;
    if ('pages' in old) {
      const inf = old as InfiniteData<FolderChildrenPage>;
      return { ...inf, pages: inf.pages.map((p) => ({ ...p, items: p.items.filter((i) => !ids.has(i.id)) })) };
    }
    if ('items' in old) {
      const page = old as FolderChildrenPage;
      return { ...page, items: page.items.filter((i) => !ids.has(i.id)) };
    }
    return old;
  });
  return snapshot;
}

function restore(qc: QueryClient, snapshot: Snapshot) {
  for (const [key, data] of snapshot) qc.setQueryData(key, data);
}

/**
 * The item's ETag for `If-Match` (CORE answers 428 without one). Grid rows (`FolderChild`) carry no rowVersion,
 * so it is read from the item itself just before the call.
 */
async function ifMatchOf(item: OpItem): Promise<string | null> {
  if (item.rowVersion != null) return etagOf(item.rowVersion);
  const { etag } = item.kind === 'folder' ? await getFolderWithEtag(item.id) : await getDocumentWithEtag(item.id);
  return etag;
}

/**
 * Move and trash with optimistic updates (T2.41): the rows leave the source folder's lists at once; when a call
 * fails, the lists are rolled back and a specific message says why (403 permission, 409 checked out / legal hold
 * / name taken / not empty). Several items are sent one by one (bulk operations come later, MASTER_PLAN §3.5).
 */
export function useItemOperations() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();

  async function run(op: OpKind, items: OpItem[], fromFolderId: string, call: (item: OpItem) => Promise<unknown>, target?: { id: string; name: string }) {
    if (items.length === 0) return { done: [] as OpItem[], failed: [] as OpItem[] };
    await qc.cancelQueries({ queryKey: [`/api/v1/folders/${fromFolderId}/children`] });
    const snapshot = removeFromLists(qc, fromFolderId, new Set(items.map((i) => i.id)));
    const done: OpItem[] = [];
    const failed: OpItem[] = [];
    for (const item of items) {
      try {
        await call(item);
        done.push(item);
      } catch (e) {
        failed.push(item);
        toast({ tone: 'danger', title: t(`ops.${op}.failedTitle`, { name: item.name }), description: operationMessage(op, e, item.name, t, target?.name) });
      }
    }
    if (failed.length > 0) {
      // Roll back, then remove only what really left the folder.
      restore(qc, snapshot);
      removeFromLists(qc, fromFolderId, new Set(done.map((i) => i.id)));
    }
    if (done.length > 0) {
      const what = done.length === 1 ? `“${done[0]!.name}”` : t('ops.items', { count: done.length });
      toast({ tone: 'success', title: op === 'move' ? t('ops.move.done', { what, target: target?.name }) : t('ops.trash.done', { what }) });
    }
    await Promise.all([
      invalidateFolder(qc, fromFolderId),
      target ? invalidateFolder(qc, target.id) : undefined,
      ...done.map((i) => (i.kind === 'document' ? invalidateDocument(qc, i.id) : invalidateFolder(qc, i.id))),
      op === 'trash' ? qc.invalidateQueries({ queryKey: ['/api/v1/documents'] }) : undefined,
    ]);
    return { done, failed };
  }

  return {
    move: (items: OpItem[], fromFolderId: string, target: { id: string; name: string }) =>
      run('move', items.filter((i) => i.id !== target.id), fromFolderId, async (i) => moveItem(i.kind, i.id, { targetFolderId: target.id }, await ifMatchOf(i)), target),
    trash: (items: OpItem[], fromFolderId: string) => run('trash', items, fromFolderId, async (i) => trashItem(i.kind, i.id, await ifMatchOf(i))),
  };
}
