import {
  PIPELINE_STAGE_ORDER,
  bulkRetryAdminJobs,
  cancelAdminJob,
  getGetPipelineStatsQueryKey,
  getListAdminJobsQueryKey,
  getPipelineStats,
  listAdminJobs,
  retryAdminJobFromStage,
  type IngestError,
  type IngestJob,
  type ListAdminJobsParams,
} from '@dms/api-client';
import { Banner, Button, DataTable, EmptyState, Icon, Link, Menu, MenuItem, Option, Select, Spinner, StatusPill, useToast, type DataTableColumn } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { Selection } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { ingestErrorMessage, problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { useReextractText } from '../documents/reextract';
import { ForbiddenPage } from '../errors/ErrorPages';
import { StageTimeline } from '../upload/StageTimeline';
import { documentHref } from '../viewer/paths';
import { intlLocale } from '../../app/i18n';

const STATUSES = ['failed', 'running', 'queued', 'review', 'completed', 'cancelled', 'all'] as const;
const ALL = 'all';
const POLL = 10_000;

const nameOf = (j: IngestJob) => j.filename || j.items[0]?.filename || j.id;
/** Stages a failed job can be re-run from: the profile's stages up to and including the one that failed. */
export const retryStages = (j: IngestJob) => {
  const failedAt = j.failure?.stage ?? j.stage;
  const end = failedAt ? j.stages.indexOf(failedAt) : -1;
  return end < 0 ? [] : j.stages.slice(0, end + 1);
};
const canRetry = (j: IngestJob) => j.status === 'failed' && j.failure?.code !== 'MALWARE';

/**
 * Admin > Pipeline (A5, T8.43, `admin.pipeline`): counters and per-stage load from `GET /admin/pipeline/stats`, the failed (or filtered) jobs
 * from `GET /admin/jobs`, "Retry from <stage>" (earlier outputs are reused: retrying from ocr does not run normalize again), cancel and a
 * bulk retry. Everything refreshes from the realtime stream and every 10 s.
 */
export function AdminPipelinePage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.pipeline');
  const qc = useQueryClient();
  const reextract = useReextractText();
  const { toast } = useToast();
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('failed');
  const [stage, setStage] = useState<string>(ALL);
  const [code, setCode] = useState<string>(ALL);
  const [selection, setSelection] = useState<Selection>(new Set());
  const nf = new Intl.NumberFormat(intlLocale(i18n.language));
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);

  const params: ListAdminJobsParams = {
    ...(status !== ALL ? { status } : {}),
    ...(stage !== ALL ? { stage: stage as ListAdminJobsParams['stage'] } : {}),
    ...(code !== ALL ? { code: code as ListAdminJobsParams['code'] } : {}),
    limit: 100,
  };
  const enabled = allowed || access.isLoading;
  const stats = useQuery({ queryKey: getGetPipelineStatsQueryKey(), queryFn: ({ signal }) => getPipelineStats(undefined, signal), refetchInterval: POLL, enabled });
  const jobs = useQuery({ queryKey: getListAdminJobsQueryKey(params), queryFn: ({ signal }) => listAdminJobs(params, undefined, signal), refetchInterval: POLL, enabled });

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['/api/v1/admin/jobs'] }), qc.invalidateQueries({ queryKey: getGetPipelineStatsQueryKey() })]);

  const retry = useMutation({
    mutationFn: ({ job, from }: { job: IngestJob; from?: string }) => retryAdminJobFromStage(job.id, from as never),
    onSuccess: (_d, { job, from }) =>
      toast({ tone: 'success', title: t('pipeline.retried', { name: nameOf(job), stage: t(`stage.${from ?? job.failure?.stage ?? job.stage ?? 'scan'}`, { defaultValue: from ?? '' }) }) }),
    onError: (e, { job }) => toast({ tone: 'danger', title: t('pipeline.retryFailed', { name: nameOf(job) }), description: problemMessage(e, t) }),
    onSettled: () => void refresh(),
  });
  const cancel = useMutation({
    mutationFn: (job: IngestJob) => cancelAdminJob(job.id),
    onSuccess: (_d, job) => toast({ tone: 'success', title: t('pipeline.cancelled', { name: nameOf(job) }) }),
    onError: (e, job) => toast({ tone: 'danger', title: t('pipeline.cancelFailed', { name: nameOf(job) }), description: problemMessage(e, t) }),
    onSettled: () => void refresh(),
  });
  const bulk = useMutation({
    mutationFn: (ids: string[]) => bulkRetryAdminJobs({ ids }),
    onSuccess: (r) =>
      toast({ tone: r.skipped.length ? 'warning' : 'success', title: t('pipeline.bulkDone', { retried: r.retried.length, skipped: r.skipped.length }) }),
    onError: (e) => toast({ tone: 'danger', title: t('pipeline.bulkFailed'), description: problemMessage(e, t) }),
    onSettled: () => {
      setSelection(new Set());
      void refresh();
    },
  });

  const columns = useMemo<DataTableColumn<IngestJob>[]>(
    () => [
      {
        id: 'file',
        header: t('uploads.columnFile'),
        isRowHeader: true,
        sortValue: (j) => nameOf(j),
        cell: (j) => (
          <span className="inline-flex items-center gap-2">
            <Icon name="document" size={18} className="text-muted shrink-0" />
            {j.documentId ? (
              <Link href={documentHref(j.documentId)}>
                <bdi>{nameOf(j)}</bdi>
              </Link>
            ) : (
              <bdi>{nameOf(j)}</bdi>
            )}
          </span>
        ),
      },
      {
        id: 'status',
        header: t('uploads.columnStatus'),
        cell: (j) => (
          <span className="flex flex-col items-start gap-1" data-testid="pipeline-job-status">
            <StatusPill tone={j.status === 'failed' ? 'danger' : j.status === 'completed' ? 'success' : j.status === 'cancelled' ? 'neutral' : 'pipeline'} icon={j.status === 'failed' ? 'alert' : undefined} className="normal-case">
              {j.status === 'failed'
                ? t('pipeline.failedAt', { stage: t(`stage.${j.failure?.stage ?? j.stage ?? 'scan'}`, { defaultValue: '' }), reason: ingestErrorMessage((j.failure ?? j.errors.at(-1)) as IngestError | undefined, t) })
                : t(`pipeline.status.${j.status}`)}
            </StatusPill>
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
          const name = nameOf(j);
          const stages = retryStages(j);
          return (
            <span className="flex gap-2">
              {canRetry(j) && (
                <Menu
                  aria-label={t('pipeline.retryMenu', { name })}
                  onAction={(k) => retry.mutate({ job: j, from: String(k) })}
                  trigger={
                    <Button aria-label={t('pipeline.retryMenu', { name })}>
                      <Icon name="restore" />
                      {t('pipeline.retry')}
                      <Icon name="chevron-down" size={14} />
                    </Button>
                  }
                >
                  {stages.map((s) => (
                    <MenuItem key={s} id={s} textValue={t('pipeline.retryFrom', { stage: t(`stage.${s}`, { defaultValue: s }) })}>
                      {t('pipeline.retryFrom', { stage: t(`stage.${s}`, { defaultValue: s }) })}
                    </MenuItem>
                  ))}
                </Menu>
              )}
              {j.cancellable && (
                <Button onPress={() => cancel.mutate(j)} aria-label={t('uploads.cancelItem', { name })}>
                  <Icon name="close" />
                  {t('uploads.cancel')}
                </Button>
              )}
            </span>
          );
        },
      },
    ],
    [t, date, retry, cancel],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;

  const selectedIds = selection === 'all' ? (jobs.data?.items ?? []).map((j) => j.id) : [...selection].map(String);
  const s = stats.data;
  const tile = (label: string, value: string, tone?: 'danger') => (
    <div className="bg-surface border border-subtle rounded-card p-3 flex flex-col gap-1">
      <dt className="label-mono text-muted m-0">{label}</dt>
      <dd className={`m-0 text-2xl font-semibold ${tone === 'danger' ? 'text-danger' : 'text-ink'}`}>{value}</dd>
    </div>
  );
  const stageItems = [{ id: ALL, label: t('pipeline.allStages') }, ...PIPELINE_STAGE_ORDER.map((id) => ({ id: id as string, label: t(`stage.${id}`) }))];
  const codeItems = [{ id: ALL, label: t('pipeline.allCodes') }, ...(s?.failedByCode ?? []).map((c) => ({ id: c.code, label: t(`ingest.errors.${c.code}`, { defaultValue: c.code }) }))];

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('pipeline.title')}
        actions={
          access.can('admin.pipeline') ? (
            <Button onPress={() => reextract.mutate(undefined)} isPending={reextract.isPending}>
              <Icon name="restore" />
              {t('textReextract.all')}
            </Button>
          ) : undefined
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('pipeline.intro')}</p>

      {stats.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : stats.error ? (
        <Banner tone="danger">{problemMessage(stats.error, t)}</Banner>
      ) : (
        s && (
          <>
            <dl className="m-0 grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3" aria-label={t('pipeline.statsLabel')}>
              {tile(t('pipeline.status.queued'), nf.format(s.byStatus.queued))}
              {tile(t('pipeline.status.running'), nf.format(s.byStatus.running))}
              {tile(t('pipeline.completedLastHour'), nf.format(s.completedLastHour))}
              {tile(t('pipeline.failedLast24h'), nf.format(s.failedLast24h), s.failedLast24h > 0 ? 'danger' : undefined)}
              {tile(t('pipeline.ocrPages'), nf.format(s.ocrPagesThisMonth))}
              {tile(t('pipeline.oldestQueued'), s.oldestQueuedAt ? date.format(new Date(s.oldestQueuedAt)) : t('pipeline.none'))}
            </dl>
            <table className="text-sm border-collapse max-w-3xl" aria-label={t('pipeline.byStage')}>
              <caption className="text-start label-mono text-muted pb-1">{t('pipeline.byStage')}</caption>
              <thead>
                <tr className="text-start text-muted">
                  <th scope="col" className="pe-4 py-1 font-medium">{t('pipeline.stage')}</th>
                  <th scope="col" className="pe-4 py-1 font-medium">{t('pipeline.status.queued')}</th>
                  <th scope="col" className="pe-4 py-1 font-medium">{t('pipeline.status.running')}</th>
                  <th scope="col" className="pe-4 py-1 font-medium">{t('pipeline.status.failed')}</th>
                  <th scope="col" className="py-1 font-medium">{t('pipeline.avgSeconds')}</th>
                </tr>
              </thead>
              <tbody>
                {s.byStage.map((row) => (
                  <tr key={row.stage} className="border-t border-subtle">
                    <th scope="row" className="pe-4 py-1 text-start font-medium text-ink">{t(`stage.${row.stage}`, { defaultValue: row.stage })}</th>
                    <td className="pe-4 py-1">{nf.format(row.queued)}</td>
                    <td className="pe-4 py-1">{nf.format(row.running)}</td>
                    <td className={`pe-4 py-1 ${row.failed ? 'text-danger font-semibold' : ''}`}>{nf.format(row.failed)}</td>
                    <td className="py-1">{row.avgSeconds24h === null ? '–' : nf.format(Math.round(row.avgSeconds24h * 10) / 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )
      )}

      <section aria-labelledby="pipeline-jobs" className="flex flex-col gap-3">
        <h2 id="pipeline-jobs" className="m-0 text-base font-semibold text-ink">
          {t('pipeline.jobs')}
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <Select label={t('pipeline.filterStatus')} selectedKey={status} onSelectionChange={(k) => setStatus(String(k) as (typeof STATUSES)[number])} items={STATUSES.map((id) => ({ id, label: id === 'all' ? t('pipeline.allStatuses') : t(`pipeline.status.${id}`) }))}>
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
          <Select label={t('pipeline.filterStage')} selectedKey={stage} onSelectionChange={(k) => setStage(String(k))} items={stageItems}>
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
          <Select label={t('pipeline.filterCode')} selectedKey={code} onSelectionChange={(k) => setCode(String(k))} items={codeItems}>
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
          <Button variant="primary" isDisabled={selectedIds.length === 0} isPending={bulk.isPending} onPress={() => bulk.mutate(selectedIds)}>
            <Icon name="restore" />
            {t('pipeline.retrySelected', { count: selectedIds.length })}
          </Button>
        </div>
        {jobs.isPending ? (
          <Spinner label={t('uploads.loading')} />
        ) : jobs.error ? (
          <Banner tone="danger">{problemMessage(jobs.error, t)}</Banner>
        ) : jobs.data.items.length === 0 ? (
          <div className="bg-surface border border-subtle rounded-card">
            <EmptyState icon="check" title={t('pipeline.emptyTitle')} description={t('pipeline.emptyBody')} />
          </div>
        ) : (
          <DataTable
            aria-label={t('pipeline.jobs')}
            columns={columns}
            rows={jobs.data.items}
            getRowId={(j) => j.id}
            getRowText={nameOf}
            selectionMode="multiple"
            showCheckboxes
            selectedKeys={selection}
            onSelectionChange={setSelection}
            defaultSortDescriptor={{ column: 'submitted', direction: 'descending' }}
          />
        )}
      </section>
    </div>
  );
}
