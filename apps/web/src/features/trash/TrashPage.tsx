import { ApiError, listTrash, restoreDocument, trashQueryKey, trashScopeQueryKey, type TrashScope, type TrashedDocument, type TrashedDocumentsPage } from '@dms/api-client';
import { Button, DataTable, EmptyState, Icon, Segment, SegmentedControl, Spinner, useToast, type DataTableColumn } from '@dms/ui';
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { useAccess } from '../auth/access';
import { EmptyTrashDialog, PurgeDocumentDialog } from './PurgeDialogs';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';
import { RecordPills } from '../documents/status';
import { intlLocale } from '../../app/i18n';

/**
 * Trash (T2.41): documents I deleted (`GET /documents?status=trashed&trashedBy=me`), newest first, with Restore.
 * Restoring is optimistic: the row leaves the list at once and comes back if the call fails.
 * With `documents.purge`: "Delete permanently" per row and "Empty trash" (the whole workspace trash), both typed to confirm;
 * those users see the whole workspace trash by default (`GET /documents?status=trashed`, with a "Deleted by" column) and can
 * switch to their own.
 */
export function TrashPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const mayPurge = useAccess().can('documents.purge');
  const [purging, setPurging] = useState<TrashedDocument | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [chosenScope, setScope] = useState<TrashScope>('all');
  const scope: TrashScope = mayPurge ? chosenScope : 'mine';
  const key = trashScopeQueryKey(scope);
  const trash = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam, signal }) => listTrash({ scope, cursor: pageParam ?? undefined }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 0,
  });
  const rows = useMemo(() => trash.data?.pages.flatMap((p) => p.items) ?? [], [trash.data]);
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);

  const restore = useMutation({
    mutationFn: (doc: TrashedDocument) => restoreDocument(doc.id),
    onMutate: async (doc) => {
      await qc.cancelQueries({ queryKey: trashQueryKey });
      type Pages = InfiniteData<TrashedDocumentsPage, string | null>;
      const before = qc.getQueryData<Pages>(key);
      qc.setQueryData<Pages>(key, (old) => old && { ...old, pages: old.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== doc.id) })) });
      return { before, key };
    },
    onError: (e, doc, context) => {
      if (context?.before) qc.setQueryData(context.key, context.before);
      const code = e instanceof ApiError ? (e.status === 403 ? 'FORBIDDEN' : e.code) : '';
      toast({
        tone: 'danger',
        title: t('trash.restoreFailed', { name: doc.name }),
        description: t(`trash.errors.${code}`, { defaultValue: problemMessage(e, t) }),
      });
    },
    onSuccess: (_d, doc) => {
      toast({ tone: 'success', title: t('trash.restored', { name: doc.name, path: doc.folderPath ?? '' }) });
    },
    onSettled: (_d, _e, doc) =>
      Promise.all([qc.invalidateQueries({ queryKey: trashQueryKey }), invalidateFolder(qc, doc.folderId), invalidateDocument(qc, doc.id)]),
  });

  const columns = useMemo<DataTableColumn<TrashedDocument>[]>(
    () => [
      {
        id: 'name',
        header: t('trash.columnName'),
        isRowHeader: true,
        sortValue: (r) => r.name,
        cell: (r) => (
          <span className="inline-flex items-center gap-2">
            <Icon name="document" size={18} className="text-muted shrink-0" />
            <bdi>{r.name}</bdi>
            <RecordPills item={r} />
          </span>
        ),
      },
      { id: 'location', header: t('trash.columnLocation'), sortValue: (r) => r.folderPath ?? '', cell: (r) => <bdi dir="ltr" className="text-fg">{r.folderPath ?? '—'}</bdi> },
      ...(scope === 'all'
        ? [
            {
              id: 'deletedBy',
              header: t('trash.columnDeletedBy'),
              sortValue: (r: TrashedDocument) => r.trashedBy?.displayName ?? '',
              cell: (r: TrashedDocument) => <bdi className="text-fg">{r.trashedBy?.displayName ?? '—'}</bdi>,
            },
          ]
        : []),
      {
        id: 'deleted',
        header: t('trash.columnDeleted'),
        sortValue: (r) => r.trashedAt ?? '',
        cell: (r) =>
          r.trashedAt ? (
            <time dateTime={r.trashedAt} className="text-fg whitespace-nowrap">
              {date.format(new Date(r.trashedAt))}
            </time>
          ) : (
            <span className="text-muted">—</span>
          ),
      },
      {
        id: 'actions',
        header: t('trash.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (r) => (
          <span className="inline-flex flex-wrap justify-end gap-2">
            <Button onPress={() => restore.mutate(r)} aria-label={t('trash.restoreItem', { name: r.name })} isDisabled={!r.rights.includes('delete')}>
              <Icon name="restore" />
              {t('trash.restore')}
            </Button>
            {mayPurge && (
              <Button variant="danger" onPress={() => setPurging(r)} aria-label={t('trash.purgeItem', { name: r.name })}>
                <Icon name="trash" />
                {t('trash.purge')}
              </Button>
            )}
          </span>
        ),
      },
    ],
    [t, date, restore, mayPurge, scope],
  );

  return (
    <>
      <PageHeader title={t('trash.title')} />
      <p className="mt-0 text-fg">{t(scope === 'all' ? 'trash.introAll' : 'trash.intro')}</p>
      {mayPurge && (
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <SegmentedControl aria-label={t('trash.scope.label')} value={scope} onChange={(k) => setScope(k as TrashScope)}>
            <Segment id="all">{t('trash.scope.all')}</Segment>
            <Segment id="mine">{t('trash.scope.mine')}</Segment>
          </SegmentedControl>
          <Button variant="danger" onPress={() => setEmptying(true)}>
            <Icon name="trash" />
            {t('trash.emptyAction')}
          </Button>
        </div>
      )}
      {purging && <PurgeDocumentDialog doc={purging} onClose={() => setPurging(null)} />}
      {emptying && <EmptyTrashDialog onClose={() => setEmptying(false)} />}
      {trash.isPending ? (
        <Spinner label={t('trash.loading')} />
      ) : trash.error ? (
        <p className="m-0 text-danger">{problemMessage(trash.error, t)}</p>
      ) : rows.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="trash" title={t('trash.emptyTitle')} description={t(scope === 'all' ? 'trash.emptyBodyAll' : 'trash.emptyBody')} />
        </div>
      ) : (
        <>
          <DataTable
            aria-label={t('trash.title')}
            columns={columns}
            rows={rows}
            getRowId={(r) => r.id}
            getRowText={(r) => r.name}
            defaultSortDescriptor={{ column: 'deleted', direction: 'descending' }}
          />
          {trash.hasNextPage && (
            <div className="flex justify-center mt-3">
              <Button onPress={() => trash.fetchNextPage()} isPending={trash.isFetchingNextPage}>
                {t('trash.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}
