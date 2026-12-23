import {
  ApiError,
  approveDisposition,
  getDisposition,
  listDispositions,
  rejectDisposition,
  type DispositionBatchOutput,
  type DispositionBatchDetailOutput,
  type DispositionItemOutput,
  type DispositionLogEntryOutput,
} from '@dms/api-client';
import { Banner, Button, DataTable, Dialog, EmptyState, Icon, Spinner, StatusPill, TextAreaField, TextField, useToast, type DataTableColumn, type PillTone } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { intlLocale } from '../../app/i18n';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { documentHref } from '../viewer/paths';
import { ForbiddenPage } from '../errors/ErrorPages';
import { dispositionReasonText } from './guards';

const TONE: Record<string, PillTone> = { pending_approval: 'records', approved: 'pipeline', executing: 'pipeline', done: 'success', partially_failed: 'danger', rejected: 'neutral' } as never;

function BatchStatus({ status }: { status: string }) {
  const { t } = useTranslation();
  return (
    <StatusPill tone={TONE[status]} className="normal-case">
      {t(`records.disp.status.${status}`)}
    </StatusPill>
  );
}

/** Approve: the person types the batch code; the button stays disabled until it matches (the server checks it too: 422 CONFIRMATION_MISMATCH). */
export function ApproveDialog({ batch, onClose }: { batch: DispositionBatchOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim().toLowerCase() === batch.code.toLowerCase();
  const approve = useMutation({
    mutationFn: () => approveDisposition(batch.id, { confirm: typed.trim() }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/dispositions'] });
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention/due'] });
      toast({ tone: 'success', title: t('records.disp.approvedToast', { code: batch.code }) });
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError && e.code === 'CONFIRMATION_MISMATCH' ? t('records.disp.mismatch') : problemMessage(e, t)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!matches) return;
    setError(null);
    approve.mutate();
  };
  return (
    <Dialog title={t('records.disp.approveTitle', { code: batch.code })} isOpen onOpenChange={(o) => !o && onClose()}>
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <Banner tone="warning">{t('records.disp.approveWarning', { count: batch.itemCount })}</Banner>
        <TextField
          label={t('records.disp.typeCode', { code: batch.code })}
          value={typed}
          onChange={(v) => {
            setTyped(v);
            setError(null);
          }}
          autoComplete="off"
          isInvalid={!!error}
          errorMessage={error ?? undefined}
        />
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isDisabled={!matches} isPending={approve.isPending}>
            {t('records.disp.approveConfirm')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RejectDialog({ batch, onClose }: { batch: DispositionBatchOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const reject = useMutation({
    mutationFn: () => rejectDisposition(batch.id, { reason: reason.trim() }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/dispositions'] });
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention/due'] });
      toast({ tone: 'success', title: t('records.disp.rejectedToast', { code: batch.code }) });
      onClose();
    },
  });
  return (
    <Dialog title={t('records.disp.rejectTitle', { code: batch.code })} isOpen onOpenChange={(o) => !o && onClose()}>
      <form
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!reason.trim()) return setInvalid(true);
          reject.mutate();
        }}
      >
        <p className="m-0 text-sm text-fg">{t('records.disp.rejectBody')}</p>
        <TextAreaField
          label={t('records.disp.rejectReason')}
          value={reason}
          onChange={(v) => {
            setReason(v);
            setInvalid(false);
          }}
          isRequired
          isInvalid={invalid}
          errorMessage={invalid ? t('records.disp.rejectReasonRequired') : undefined}
        />
        {reject.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(reject.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={reject.isPending}>
            {t('records.disp.rejectConfirm')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function logText(t: ReturnType<typeof useTranslation>['t'], e: DispositionLogEntryOutput): string {
  const reason = (e.details as { reason?: string } | null)?.reason;
  return t(`records.disp.log.${e.kind}`, { defaultValue: e.kind }) + (reason ? `: ${reason}` : '');
}

/** The batch detail: summary, items and the log. Polls while the batch is approved or executing. */
function BatchDetail({ id, canApprove }: { id: string; canApprove: boolean }) {
  const { t, i18n } = useTranslation();
  const [dialog, setDialog] = useState<'approve' | 'reject' | null>(null);
  const q = useQuery({
    queryKey: ['/api/v1/dispositions', id],
    queryFn: ({ signal }) => getDisposition(id, undefined, signal),
    refetchInterval: (query) => (query.state.data && ['approved', 'executing'].includes(query.state.data.status) ? 2000 : false),
  });
  const dt = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);
  const num = useMemo(() => new Intl.NumberFormat(intlLocale(i18n.language)), [i18n.language]);
  const itemColumns = useMemo<DataTableColumn<DispositionItemOutput>[]>(
    () => [
      { id: 'name', header: t('records.dueList.document'), isRowHeader: true, minWidth: 200, cell: (r) => <Link to={documentHref(r.documentId)} className="font-medium text-ink underline-offset-2 hover:underline"><bdi>{r.name}</bdi></Link> },
      { id: 'folder', header: t('records.impact.folder'), cell: (r) => <bdi dir="ltr">{r.folderPath}</bdi> },
      { id: 'schedule', header: t('records.dueList.schedule'), cell: (r) => <bdi>{r.scheduleCode}</bdi> },
      { id: 'status', header: t('records.dueList.state'), minWidth: 220, cell: (r) => <span>{t(`records.disp.itemStatus.${r.status}`)}{r.reason ? `: ${dispositionReasonText(t, i18n.language, r.reason)}` : ''}</span> },
    ],
    [t, i18n.language],
  );
  if (q.isPending) return <Spinner label={t('app.loading')} />;
  if (q.error) return <Banner tone="danger">{problemMessage(q.error, t)}</Banner>;
  const b: DispositionBatchDetailOutput = q.data;
  return (
    <section aria-label={t('records.disp.detailLabel', { code: b.code })} className="flex flex-col gap-4 bg-surface border border-subtle rounded-card p-4" data-testid="batch-detail">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="m-0 text-lg font-semibold text-ink">
          <bdi>{b.code}</bdi>
        </h2>
        <span data-testid="batch-status">
          <BatchStatus status={b.status} />
        </span>
        {b.autoApproved && <span className="text-sm text-muted">{t('records.disp.autoApproved')}</span>}
        {b.status === 'pending_approval' && canApprove && (
          <span className="ms-auto flex gap-2">
            <Button variant="primary" onPress={() => setDialog('approve')}>
              {t('records.disp.approve')}
            </Button>
            <Button onPress={() => setDialog('reject')}>{t('records.disp.reject')}</Button>
          </span>
        )}
      </div>
      <p className="m-0 text-sm text-fg" data-testid="batch-counts">
        {t('records.disp.counts', { total: num.format(b.itemCount), done: num.format(b.counts.done), pending: num.format(b.counts.pending), skipped: num.format(b.counts.skipped), failed: num.format(b.counts.failed) })}
      </p>
      {b.rejectReason && <Banner tone="info">{t('records.disp.rejectedWith', { reason: b.rejectReason })}</Banner>}
      <div>
        <h3 className="m-0 mb-2 text-base font-medium text-ink">{t('records.disp.items')}</h3>
        <DataTable aria-label={t('records.disp.items')} columns={itemColumns} rows={b.items} getRowId={(r) => r.id} getRowText={(r) => r.name} height="16rem" />
      </div>
      <div>
        <h3 className="m-0 mb-2 text-base font-medium text-ink">{t('records.disp.log_title')}</h3>
        <table className="w-full text-sm border-collapse" data-testid="batch-log">
          <caption className="sr-only">{t('records.disp.log_title')}</caption>
          <thead>
            <tr className="text-muted">
              <th scope="col" className="py-1 pe-3 font-medium text-start">{t('records.disp.logWhen')}</th>
              <th scope="col" className="py-1 pe-3 font-medium text-start">{t('records.disp.logWho')}</th>
              <th scope="col" className="py-1 font-medium text-start">{t('records.disp.logWhat')}</th>
            </tr>
          </thead>
          <tbody>
            {b.log.map((e) => (
              <tr key={e.id} className="border-t border-subtle">
                <td className="py-1 pe-3 text-fg">{dt.format(new Date(e.at))}</td>
                <td className="py-1 pe-3 text-fg"><bdi>{e.actor?.displayName ?? t('records.disp.system')}</bdi></td>
                <td className="py-1 text-ink">{logText(t, e)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {dialog === 'approve' && <ApproveDialog batch={b} onClose={() => setDialog(null)} />}
      {dialog === 'reject' && <RejectDialog batch={b} onClose={() => setDialog(null)} />}
    </section>
  );
}

/** Records > Dispositions S21 (`records.manage` or `records.dispose_approve`): the batches, the detail with items and log, Approve (typed code) and Reject. */
export function DispositionsPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('records.manage') || access.can('records.dispose_approve');
  const { batchId } = useParams();
  const navigate = useNavigate();
  const dt = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }), [i18n.language]);
  const list = useQuery({
    queryKey: ['/api/v1/dispositions', 'list'],
    queryFn: ({ signal }) => listDispositions({ limit: 100 }, undefined, signal),
    enabled: allowed || access.isLoading,
    refetchInterval: (q) => (q.state.data?.items.some((b) => ['approved', 'executing'].includes(b.status)) ? 2000 : false),
  });
  const columns = useMemo<DataTableColumn<DispositionBatchOutput>[]>(
    () => [
      { id: 'code', header: t('records.disp.code'), isRowHeader: true, sortValue: (b) => b.code, cell: (b) => <bdi className="font-medium text-ink">{b.code}</bdi> },
      { id: 'status', header: t('records.disp.statusCol'), sortValue: (b) => b.status, cell: (b) => <BatchStatus status={b.status} /> },
      { id: 'items', header: t('records.disp.itemsCol'), sortValue: (b) => b.itemCount, cell: (b) => t('records.disp.countsShort', { total: b.itemCount, done: b.counts.done, skipped: b.counts.skipped, failed: b.counts.failed }) },
      { id: 'by', header: t('records.disp.requester'), cell: (b) => <bdi>{b.requestedBy?.displayName ?? ''}</bdi> },
      { id: 'created', header: t('records.disp.created'), sortValue: (b) => b.requestedAt, cell: (b) => dt.format(new Date(b.requestedAt)) },
    ],
    [t, dt],
  );
  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('records.disp.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('records.disp.intro')}</p>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="shield" title={t('records.disp.emptyTitle')} description={t('records.disp.emptyBody')} />
        </div>
      ) : (
        <DataTable
          aria-label={t('records.disp.title')}
          columns={columns}
          rows={list.data.items}
          getRowId={(b) => b.id}
          getRowText={(b) => b.code}
          selectionMode="single"
          selectedKeys={batchId ? new Set([batchId]) : new Set()}
          onSelectionChange={(k) => {
            const id = k === 'all' ? null : [...k][0];
            if (id) navigate(`/records/dispositions/${id}`);
          }}
          onRowAction={(id) => navigate(`/records/dispositions/${id}`)}
          defaultSortDescriptor={{ column: 'created', direction: 'descending' }}
          height="14rem"
        />
      )}
      {batchId ? <BatchDetail key={batchId} id={batchId} canApprove={access.can('records.dispose_approve')} /> : list.data && list.data.items.length > 0 && <p className="m-0 text-sm text-muted"><Icon name="info" size={14} /> {t('records.disp.pick')}</p>}
    </div>
  );
}
