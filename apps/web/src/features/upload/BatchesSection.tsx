import { getListIngestBatchesQueryKey, listIngestBatches, type IngestBatch } from '@dms/api-client';
import { DataTable, Link, Spinner, StatusPill, type DataTableColumn, type PillTone } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { batchActive, batchLabel } from './BatchPage';
import { intlLocale } from '../../app/i18n';

const tone = (s: IngestBatch['status']): PillTone => (s === 'failed' ? 'danger' : s === 'completed' ? 'success' : s === 'cancelled' ? 'neutral' : 'pipeline');

/** "Bulk imports" on My imports: the caller's batches (T10.40), each linking to its batch view. Nothing is shown until there is one. */
export function BatchesSection() {
  const { t, i18n } = useTranslation();
  const params = { submittedBy: 'me' as const, limit: 50 };
  const list = useQuery({
    queryKey: getListIngestBatchesQueryKey(params),
    queryFn: ({ signal }) => listIngestBatches(params, undefined, signal),
    refetchInterval: (q) => (q.state.data?.items.some(batchActive) ? 3000 : false),
  });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);
  const columns = useMemo<DataTableColumn<IngestBatch>[]>(
    () => [
      {
        id: 'name',
        header: t('batches.columns.name'),
        isRowHeader: true,
        sortValue: (b) => batchLabel(b, (id) => id),
        cell: (b) => (
          <Link href={`/uploads/batches/${b.id}`}>
            <bdi>{batchLabel(b, (id) => t('batches.unnamed', { id }))}</bdi>
          </Link>
        ),
      },
      { id: 'status', header: t('batches.columns.state'), sortValue: (b) => b.status, cell: (b) => <StatusPill tone={tone(b.status)} className="normal-case">{t(`batches.status.${b.status}`)}</StatusPill> },
      {
        id: 'rows',
        header: t('batches.columns.rows'),
        align: 'end',
        sortValue: (b) => b.counts.total,
        cell: (b) => t('batches.progressValue', { done: b.counts.completed + b.counts.failed + b.counts.cancelled, total: b.counts.total }),
      },
      {
        id: 'submitted',
        header: t('batches.columns.submitted'),
        sortValue: (b) => b.createdAt,
        cell: (b) => <time dateTime={b.createdAt}>{date.format(new Date(b.createdAt))}</time>,
      },
    ],
    [t, date],
  );
  if (list.isPending) return <Spinner label={t('batches.loadingList')} />;
  if (list.error) return <p className="m-0 text-danger">{problemMessage(list.error, t)}</p>;
  if (list.data.items.length === 0) return null;
  return (
    <section aria-labelledby="bulk-imports" className="flex flex-col gap-2 mt-6">
      <h2 id="bulk-imports" className="m-0 text-base font-semibold text-ink">
        {t('batches.listTitle')}
      </h2>
      <DataTable aria-label={t('batches.listTitle')} columns={columns} rows={list.data.items} getRowId={(b) => b.id} getRowText={(b) => batchLabel(b, (id) => id)} defaultSortDescriptor={{ column: 'submitted', direction: 'descending' }} />
    </section>
  );
}
