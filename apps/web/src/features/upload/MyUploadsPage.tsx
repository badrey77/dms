import {
  cancelIngestJob,
  isCancellable,
  isIngestFinal,
  isRetryable,
  listMyIngestJobs,
  myIngestJobsQueryKey,
  retryIngestJob,
  type IngestError,
  type IngestJob,
  type ListIngestJobsStatus,
} from '@dms/api-client';
import { Button, DataTable, EmptyState, Icon, Link, Option, Select, Spinner, StatusPill, useToast, type DataTableColumn } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { ingestErrorMessage, problemMessage } from '../../lib/problems';
import { POLL_MS } from '../documents/queries';
import { documentHref } from '../viewer/paths';
import { BatchesSection } from './BatchesSection';
import { StageTimeline } from './StageTimeline';
import { intlLocale } from '../../app/i18n';

const FILTERS = ['all', 'running', 'failed', 'completed', 'cancelled'] as const;
type Filter = (typeof FILTERS)[number];

/** "Failed: malware detected (quarantined)", "Processing: scan", "Added"… always text, never colour alone. */
export function jobStatusText(job: IngestJob, t: TFunction): string {
  switch (job.status) {
    case 'failed':
      return t('ingest.failedWith', { reason: ingestErrorMessage((job.failure ?? job.errors.at(-1)) as IngestError | undefined, t) });
    case 'running':
    case 'queued':
      return job.stage ? t('status.processingStage', { stage: t(`stage.${job.stage}`, { defaultValue: job.stage }) }) : t('uploads.queued');
    case 'review':
      return t('status.review');
    case 'completed':
      return t('uploads.completed');
    default:
      return t('uploads.cancelled');
  }
}

/** PIPE's `filename` (T2.20), else the primary item's name. */
const fileOf = (j: IngestJob) => j.filename || j.items[0]?.filename || '';

const tone = (s: IngestJob['status']) => (s === 'failed' ? 'danger' : s === 'completed' ? 'success' : s === 'cancelled' ? 'neutral' : 'pipeline');

/**
 * My uploads (T2.43, S13): `GET /ingest?submittedBy=me&status=`. Failures read as text ("Failed: malware detected
 * (quarantined)"); Retry is offered only for a retryable failure, Cancel only while a job can still stop.
 */
export function MyUploadsPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useSearchParams();
  const filterParam = search.get('status') as Filter | null;
  const filter: Filter = filterParam && FILTERS.includes(filterParam) ? filterParam : 'all';
  const status: ListIngestJobsStatus | undefined = filter === 'all' ? undefined : filter;
  const jobs = useQuery({
    queryKey: myIngestJobsQueryKey(status),
    queryFn: ({ signal }) => listMyIngestJobs({ status }, signal),
    refetchInterval: (q) => (q.state.data?.items.some((j) => !isIngestFinal(j)) ? POLL_MS : false),
  });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);

  const act = useMutation({
    mutationFn: ({ job, action }: { job: IngestJob; action: 'retry' | 'cancel' }) => (action === 'retry' ? retryIngestJob(job.id) : cancelIngestJob(job.id)),
    onSuccess: (_d, { job, action }) =>
      toast({ tone: 'success', title: t(action === 'retry' ? 'uploads.retried' : 'uploads.cancelledToast', { name: fileOf(job) }) }),
    onError: (e, { job, action }) =>
      toast({ tone: 'danger', title: t(action === 'retry' ? 'uploads.retryFailed' : 'uploads.cancelFailed', { name: fileOf(job) }), description: problemMessage(e, t) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['/api/v1/ingest', 'mine'] }),
  });

  const columns = useMemo<DataTableColumn<IngestJob>[]>(
    () => [
      {
        id: 'file',
        header: t('uploads.columnFile'),
        isRowHeader: true,
        sortValue: (j) => fileOf(j),
        cell: (j) => (
          <span className="inline-flex items-center gap-2">
            <Icon name="document" size={18} className="text-muted shrink-0" />
            {j.status === 'completed' && j.documentId ? (
              <Link href={documentHref(j.documentId)}>
                <bdi>{fileOf(j)}</bdi>
              </Link>
            ) : (
              <bdi>{fileOf(j)}</bdi>
            )}
          </span>
        ),
      },
      {
        id: 'status',
        header: t('uploads.columnStatus'),
        cell: (j) => (
          <span className="flex flex-col items-start gap-0.5" data-testid="job-status">
            <StatusPill tone={tone(j.status)} icon={j.status === 'failed' ? 'alert' : undefined} className="normal-case">
              {jobStatusText(j, t)}
            </StatusPill>
            {j.status === 'failed' && !isRetryable(j) && <span className="text-xs text-muted">{t('uploads.notRetryable')}</span>}
            <StageTimeline job={j} />
          </span>
        ),
      },
      {
        id: 'submitted',
        header: t('uploads.columnSubmitted'),
        sortValue: (j) => j.createdAt,
        cell: (j) => (
          <time dateTime={j.createdAt} className="text-fg whitespace-nowrap">
            {date.format(new Date(j.createdAt))}
          </time>
        ),
      },
      {
        id: 'actions',
        header: t('uploads.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (j) => {
          const name = fileOf(j);
          return (
            <span className="flex gap-2">
              {j.status === 'failed' && (
                <Button
                  onPress={() => act.mutate({ job: j, action: 'retry' })}
                  isDisabled={!isRetryable(j)}
                  aria-label={t('uploads.retryItem', { name })}
                >
                  <Icon name="restore" />
                  {t('uploads.retry')}
                </Button>
              )}
              {isCancellable(j) && (
                <Button onPress={() => act.mutate({ job: j, action: 'cancel' })} aria-label={t('uploads.cancelItem', { name })}>
                  <Icon name="close" />
                  {t('uploads.cancel')}
                </Button>
              )}
            </span>
          );
        },
      },
    ],
    [t, date, act],
  );

  return (
    <>
      <PageHeader
        title={t('uploads.title')}
        actions={
          <Select
            label={t('uploads.filter')}
            selectedKey={filter}
            onSelectionChange={(k) =>
              setSearch((prev) => {
                const next = new URLSearchParams(prev);
                if (k === 'all') next.delete('status');
                else next.set('status', String(k));
                return next;
              })
            }
            items={FILTERS.map((id) => ({ id, label: t(`uploads.filters.${id}`) }))}
          >
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
        }
      />
      {jobs.isPending ? (
        <Spinner label={t('uploads.loading')} />
      ) : jobs.error ? (
        <p className="m-0 text-danger">{problemMessage(jobs.error, t)}</p>
      ) : jobs.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="inbox" title={t('uploads.emptyTitle')} description={t('uploads.emptyBody')} />
        </div>
      ) : (
        <DataTable
          aria-label={t('uploads.title')}
          columns={columns}
          rows={jobs.data.items}
          getRowId={(j) => j.id}
          getRowText={(j) => fileOf(j) || j.id}
          defaultSortDescriptor={{ column: 'submitted', direction: 'descending' }}
          getRowClassName={(j) => (j.status === 'cancelled' ? 'text-muted' : undefined)}
        />
      )}
      <BatchesSection />
    </>
  );
}
