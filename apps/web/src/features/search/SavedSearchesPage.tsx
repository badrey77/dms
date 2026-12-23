import { deleteSavedSearch, listSavedSearches, savedSearchesQueryKey, type SavedSearchItem } from '@dms/api-client';
import { AlertDialog, Button, DataTable, EmptyState, Icon, Link, Spinner, useToast, type DataTableColumn } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { SavedSearchDialog } from './SavedSearchDialog';
import { searchHref } from './searchUrl';
import { intlLocale } from '../../app/i18n';

const runHref = (s: SavedSearchItem) => searchHref(s.query);

/**
 * Saved searches S11 (T5.43): the caller's own and those shared with them. Run = the search page with the saved
 * query (it runs with the caller's rights); the owner may rename, share and delete.
 */
export function SavedSearchesPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useQuery({ queryKey: savedSearchesQueryKey, queryFn: ({ signal }) => listSavedSearches(signal) });
  const [dialog, setDialog] = useState<null | { mode: 'rename' | 'share' | 'delete'; saved: SavedSearchItem }>(null);
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }), [i18n.language]);

  const remove = useMutation({
    mutationFn: (s: SavedSearchItem) => deleteSavedSearch(s.id),
    onSuccess: (_d, s) => toast({ tone: 'success', title: t('savedSearches.done.delete', { name: s.name }) }),
    onError: (e) => toast({ tone: 'danger', title: t('savedSearches.deleteFailed'), description: problemMessage(e, t) }),
    onSettled: () => qc.invalidateQueries({ queryKey: savedSearchesQueryKey }),
  });

  const columns = useMemo<DataTableColumn<SavedSearchItem>[]>(
    () => [
      {
        id: 'name',
        header: t('savedSearches.columnName'),
        isRowHeader: true,
        sortValue: (s) => s.name,
        cell: (s) => (
          <Link href={runHref(s)} aria-label={t('savedSearches.run', { name: s.name })}>
            {s.name}
          </Link>
        ),
      },
      { id: 'query', header: t('savedSearches.columnQuery'), cell: (s) => <code dir="ltr" className="font-mono text-xs text-ink">{s.query.q || '—'}</code> },
      {
        id: 'owner',
        header: t('savedSearches.columnOwner'),
        sortValue: (s) => s.owner.displayName,
        cell: (s) => (s.mine ? t('savedSearches.you') : s.owner.displayName),
      },
      {
        id: 'shared',
        header: t('savedSearches.columnShared'),
        cell: (s) =>
          s.sharedWith.length ? s.sharedWith.map((x) => (x.type === 'group' ? t('permissions.principal.group', { name: x.displayName }) : x.displayName)).join(', ') : '—',
      },
      {
        id: 'updated',
        header: t('savedSearches.columnUpdated'),
        sortValue: (s) => s.updatedAt,
        cell: (s) => <time dateTime={s.updatedAt}>{date.format(new Date(s.updatedAt))}</time>,
      },
      {
        id: 'actions',
        header: t('admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (s) =>
          s.mine ? (
            <span className="flex gap-1">
              <Button variant="ghost" onPress={() => setDialog({ mode: 'rename', saved: s })} aria-label={t('savedSearches.renameNamed', { name: s.name })}>
                <Icon name="pencil" />
                {t('items.rename')}
              </Button>
              <Button variant="ghost" onPress={() => setDialog({ mode: 'share', saved: s })} aria-label={t('savedSearches.shareNamed', { name: s.name })}>
                <Icon name="users" />
                {t('savedSearches.share')}
              </Button>
              <Button variant="ghost" onPress={() => setDialog({ mode: 'delete', saved: s })} aria-label={t('savedSearches.deleteNamed', { name: s.name })}>
                <Icon name="trash" />
                {t('savedSearches.delete')}
              </Button>
            </span>
          ) : (
            <span className="text-xs text-muted">{t('savedSearches.sharedWithYou')}</span>
          ),
      },
    ],
    [t, date],
  );

  return (
    <>
      <PageHeader title={t('savedSearches.title')} />
      {list.isPending ? (
        <Spinner label={t('savedSearches.loading')} />
      ) : list.error ? (
        <p className="m-0 text-danger">{problemMessage(list.error, t)}</p>
      ) : list.data.items.length === 0 ? (
        <EmptyState icon="bookmark" title={t('savedSearches.emptyTitle')} description={t('savedSearches.emptyBody')} />
      ) : (
        <DataTable
          aria-label={t('savedSearches.title')}
          columns={columns}
          rows={list.data.items}
          getRowId={(s) => s.id}
          getRowText={(s) => s.name}
          defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
        />
      )}
      {(dialog?.mode === 'rename' || dialog?.mode === 'share') && <SavedSearchDialog mode={dialog.mode} saved={dialog.saved} onClose={() => setDialog(null)} />}
      {dialog?.mode === 'delete' && (
        <AlertDialog
          isOpen
          destructive
          title={t('savedSearches.deleteTitle', { name: dialog.saved.name })}
          confirmLabel={t('savedSearches.delete')}
          cancelLabel={t('items.cancel')}
          onOpenChange={(o) => !o && setDialog(null)}
          onConfirm={() => remove.mutate(dialog.saved)}
        >
          {t('savedSearches.deleteBody')}
        </AlertDialog>
      )}
    </>
  );
}
