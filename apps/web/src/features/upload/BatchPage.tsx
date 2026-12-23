import {
  getGetIngestBatchQueryKey,
  getIngestBatch,
  listIngestBatchRows,
  retryIngestJob,
  type BatchRow,
  type IngestBatch,
  type ListIngestBatchRowsState,
} from '@dms/api-client';
import { Banner, Button, DataTable, EmptyState, Icon, Link, Option, Progress, Select, Spinner, StatusPill, useToast, type DataTableColumn, type PillTone } from '@dms/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { documentHref } from '../viewer/paths';
import { intlLocale } from '../../app/i18n';

const STATES = ['queued', 'running', 'review', 'completed', 'failed', 'cancelled'] as const;
const FILTERS = ['all', 'failed', 'running', 'queued', 'review', 'completed', 'cancelled'] as const;
type Filter = (typeof FILTERS)[number];
const POLL_MS = 2000;
const PAGE = 100;

const batchTone = (s: IngestBatch['status']): PillTone => (s === 'failed' ? 'danger' : s === 'completed' ? 'success' : s === 'cancelled' ? 'neutral' : 'pipeline');
const rowTone = (s: BatchRow['state']): PillTone => (s === 'failed' ? 'danger' : s === 'completed' ? 'success' : s === 'cancelled' ? 'neutral' : 'pipeline');
export const batchActive = (b: Pick<IngestBatch, 'status'> | undefined) => !b || b.status === 'running' || b.status === 'open';

/** Label of a batch in lists and headings: its name, else a short id. */
export const batchLabel = (b: IngestBatch, unnamed: (id: string) => string) => b.name || unnamed(b.id.slice(0, 8));

/**
 * Batch view (T10.40, `/uploads/batches/:batchId`): live counts by state and a progress bar (the realtime `batch.updated` event refetches;
 * polling every 2 s while the batch runs is the fallback), and the rows with their state and error, filterable by state. A failed row can
 * be retried (the existing job retry).
 */
export function BatchPage() {
  const { t, i18n } = useTranslation();
  const { batchId = '' } = useParams();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useSearchParams();
  const raw = search.get('state') as Filter | null;
  const filter: Filter = raw && FILTERS.includes(raw) ? raw : 'all';
  const nf = new Intl.NumberFormat(intlLocale(i18n.language));

  const batch = useQuery({
    queryKey: getGetIngestBatchQueryKey(batchId),
    queryFn: ({ signal }) => getIngestBatch(batchId, undefined, signal),
    refetchInterval: (q) => (batchActive(q.state.data) ? POLL_MS : false),
    retry: (n, e) => (e as { status?: number }).status !== 404 && n < 2,
  });
  const running = batchActive(batch.data);
  const state = filter === 'all' ? undefined : (filter as ListIngestBatchRowsState);
  const rows = useInfiniteQuery({
    queryKey: [`/api/v1/ingest/batches/${batchId}/rows`, { state, limit: PAGE }],
    queryFn: ({ signal, pageParam }) => listIngestBatchRows(batchId, { ...(state ? { state } : {}), limit: PAGE, ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: running ? POLL_MS * 2 : false,
    enabled: !!batch.data,
  });
  const items = useMemo(() => rows.data?.pages.flatMap((p) => p.items) ?? [], [rows.data]);

  const retry = useMutation({
    mutationFn: (row: BatchRow) => retryIngestJob(row.jobId!),
    onSuccess: (_d, row) => toast({ tone: 'success', title: t('batches.retried', { line: row.lineNo }) }),
    onError: (e, row) => toast({ tone: 'danger', title: t('batches.retryFailed', { line: row.lineNo }), description: problemMessage(e, t) }),
    onSettled: () => void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/api/v1/ingest/batches') }),
  });

  const columns = useMemo<DataTableColumn<BatchRow>[]>(
    () => [
      { id: 'line', header: t('batches.columns.line'), isRowHeader: true, align: 'end', sortValue: (r) => r.lineNo, cell: (r) => r.lineNo },
      {
        id: 'file',
        header: t('batches.columns.file'),
        sortValue: (r) => r.filePath,
        cell: (r) =>
          r.state === 'completed' && r.documentId ? (
            <Link href={documentHref(r.documentId)}>
              <bdi>{r.filePath}</bdi>
            </Link>
          ) : (
            <bdi>{r.filePath}</bdi>
          ),
      },
      { id: 'folder', header: t('batches.columns.folder'), sortValue: (r) => r.folderPath, cell: (r) => <bdi dir="ltr">{r.folderPath}</bdi> },
      { id: 'template', header: t('batches.columns.template'), sortValue: (r) => r.templateKey ?? '', cell: (r) => r.templateKey ?? t('app.none') },
      {
        id: 'state',
        header: t('batches.columns.state'),
        sortValue: (r) => r.state,
        cell: (r) => (
          <StatusPill tone={rowTone(r.state)} icon={r.state === 'failed' ? 'alert' : undefined} className="normal-case">
            {t(`batches.state.${r.state}`)}
          </StatusPill>
        ),
      },
      {
        id: 'detail',
        header: t('batches.columns.detail'),
        cell: (r) => (
          <span className="flex items-center gap-2">
            {r.error ? <span className="text-danger">{t('batches.failedAt', { message: r.error.message, stage: t(`stage.${r.error.stage}`, { defaultValue: String(r.error.stage ?? '') }) })}</span> : null}
            {r.state === 'failed' && r.jobId && (
              <Button onPress={() => retry.mutate(r)} aria-label={t('batches.retryRow', { line: r.lineNo })}>
                <Icon name="restore" />
                {t('batches.retry')}
              </Button>
            )}
          </span>
        ),
      },
    ],
    [t, retry],
  );

  if (batch.isPending) return <Spinner label={t('batches.loading')} />;
  if (batch.error || !batch.data)
    return (
      <>
        <PageHeader title={t('batches.title')} />
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState
            icon="inbox"
            title={t('batches.notFoundTitle')}
            description={batch.error ? problemMessage(batch.error, t) || t('batches.notFoundBody') : t('batches.notFoundBody')}
            actions={<Link href="/uploads">{t('batches.backToImports')}</Link>}
          />
        </div>
      </>
    );

  const b = batch.data;
  const c = b.counts;
  const done = c.completed + c.failed + c.cancelled;
  const tone = c.failed ? 'danger' : done === c.total && c.total > 0 ? 'success' : 'pipeline';
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={batchLabel(b, (id) => t('batches.unnamed', { id }))} before={<Link href="/uploads">{t('batches.backToImports')}</Link>} actions={<StatusPill tone={batchTone(b.status)} className="normal-case">{t(`batches.status.${b.status}`)}</StatusPill>} />
      <section aria-label={t('batches.progress')} className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
        <Progress label={t('batches.progress')} value={c.total ? Math.round((done / c.total) * 100) : 0} valueLabel={t('batches.progressValue', { done: nf.format(done), total: nf.format(c.total) })} tone={tone} />
        <dl aria-label={t('batches.counts')} className="m-0 grid grid-cols-3 sm:grid-cols-6 gap-3" data-testid="batch-counts">
          {STATES.map((s) => (
            <div key={s} className="flex flex-col">
              <dt className="text-xs text-muted">{t(`batches.state.${s}`)}</dt>
              <dd className="m-0 text-lg font-semibold text-ink">{nf.format(c[s])}</dd>
            </div>
          ))}
        </dl>
      </section>
      {c.failed > 0 && !running && <Banner tone="warning">{t('batches.state.failed')}: {nf.format(c.failed)}</Banner>}
      <section aria-labelledby="batch-rows" className="flex flex-col gap-2">
        <div className="flex items-end gap-3">
          <h2 id="batch-rows" className="m-0 text-base font-semibold text-ink">
            {t('batches.rows')}
          </h2>
          <div className="ms-auto">
            <Select
              label={t('batches.filter')}
              selectedKey={filter}
              onSelectionChange={(k) =>
                setSearch((prev) => {
                  const next = new URLSearchParams(prev);
                  if (k === 'all') next.delete('state');
                  else next.set('state', String(k));
                  return next;
                })
              }
              items={FILTERS.map((id) => ({ id, label: id === 'failed' ? t('batches.onlyErrors') : t(`batches.state.${id === 'all' ? 'all' : id}`) }))}
            >
              {(o) => <Option id={o.id}>{o.label}</Option>}
            </Select>
          </div>
        </div>
        {rows.isPending ? (
          <Spinner label={t('batches.loading')} />
        ) : rows.error ? (
          <Banner tone="danger">{problemMessage(rows.error, t)}</Banner>
        ) : items.length === 0 ? (
          <p className="m-0 text-muted">{t('batches.noRows')}</p>
        ) : (
          <>
            <DataTable aria-label={t('batches.rows')} columns={columns} rows={items} getRowId={(r) => String(r.lineNo)} getRowText={(r) => r.filePath} defaultSortDescriptor={{ column: 'line', direction: 'ascending' }} />
            {rows.hasNextPage && (
              <div>
                <Button onPress={() => void rows.fetchNextPage()} isPending={rows.isFetchingNextPage}>
                  {t('batches.loadMore')}
                </Button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
