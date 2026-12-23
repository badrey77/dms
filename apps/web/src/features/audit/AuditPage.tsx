import { exportAuditEvents, getAuditExport, listAuditEvents, verifyAuditChain, type AuditEvent, type AuditExportOutput, type AuditVerify, type ListAuditEventsParams, type Principal } from '@dms/api-client';
import { Banner, Button, DataTable, Dialog, EmptyState, Icon, KeyValueList, Spinner, StatusPill, TextField, type DataTableColumn } from '@dms/ui';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { PrincipalSearch } from '../permissions/PrincipalSearch';

interface Filters {
  actor: Principal | null;
  action: string;
  resourceType: string;
  resourceId: string;
  from: string;
  to: string;
}
const EMPTY: Filters = { actor: null, action: '', resourceType: '', resourceId: '', from: '', to: '' };

/** The query parameters of a filter set (the same for the list and the export). `to` is inclusive: the end of that day. */
export function paramsOf(f: Filters): ListAuditEventsParams {
  const p: ListAuditEventsParams = {};
  if (f.actor?.id) p.actorId = f.actor.id;
  if (f.action.trim()) p.action = f.action.trim();
  if (f.resourceType.trim()) p.resourceType = f.resourceType.trim();
  if (f.resourceId.trim()) p.resourceId = f.resourceId.trim();
  if (f.from) p.from = new Date(`${f.from}T00:00:00`).toISOString();
  if (f.to) p.to = new Date(`${f.to}T23:59:59.999`).toISOString();
  return p;
}

/** Saves the CSV of a finished export (fetched with the session cookie, then saved: also works on the mock build). */
async function saveExport(url: string) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(String(res.status));
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'audit.csv';
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

function ExportStatus({ id }: { id: string }) {
  const { t } = useTranslation();
  const q = useQuery<AuditExportOutput>({
    queryKey: ['/api/v1/audit/exports', id],
    queryFn: ({ signal }) => getAuditExport(id, undefined, signal),
    refetchInterval: (query) => (query.state.data && ['done', 'failed'].includes(query.state.data.status) ? false : 1500),
  });
  const save = useMutation({ mutationFn: (url: string) => saveExport(url) });
  const e = q.data;
  return (
    <div role="status" data-testid="export-status" className="flex flex-wrap items-center gap-3 text-sm text-ink">
      {!e || e.status === 'queued' || e.status === 'running' ? (
        <>
          <Spinner label={t('audit.exportRunning')} />
          <span>{t('audit.exportRunning')}</span>
        </>
      ) : e.status === 'failed' ? (
        <Banner tone="danger">{t('audit.exportFailed', { error: e.error ?? '' })}</Banner>
      ) : (
        <>
          <span>{t('audit.exportDone', { count: e.rowCount ?? 0 })}{e.truncated ? ` ${t('audit.exportTruncated')}` : ''}</span>
          <Button variant="primary" isPending={save.isPending} onPress={() => e.downloadUrl && save.mutate(e.downloadUrl)}>
            <Icon name="download" />
            {t('audit.exportDownload')}
          </Button>
          {save.isError && <span className="text-danger">{t('audit.exportDownloadFailed')}</span>}
        </>
      )}
    </div>
  );
}

function VerifyResult({ v }: { v: AuditVerify }) {
  const { t, i18n } = useTranslation();
  const num = new Intl.NumberFormat(intlLocale(i18n.language));
  return (
    <Banner tone={v.ok ? 'success' : 'danger'} role="status" title={v.ok ? t('audit.verifyOk') : t('audit.verifyBad')}>
      <span data-testid="verify-result">
        {v.ok ? t('audit.verifyChecked', { count: num.format(v.checked) }) : t('audit.verifyFirstBad', { seq: num.format(v.firstBadSeq ?? 0), checked: num.format(v.checked) })}
        {v.unsealed > 0 ? ` ${t('audit.verifyUnsealed', { count: v.unsealed })}` : ''}
      </span>
    </Banner>
  );
}

function EventDrawer({ event, onClose }: { event: AuditEvent; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const when = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(event.occurredAt));
  const v = (x: string | number | null | undefined) => (x === null || x === undefined || x === '' ? '—' : <bdi dir="ltr">{String(x)}</bdi>);
  return (
    <Dialog title={t('audit.detailTitle')} isOpen onOpenChange={(o) => !o && onClose()} placement="end" size="lg" actions={(close) => <Button onPress={close}>{t('items.close')}</Button>}>
      <div className="flex flex-col gap-4" data-testid="audit-detail">
        <KeyValueList
          items={[
            { key: 'action', label: t('audit.action'), value: v(event.action) },
            { key: 'when', label: t('audit.when'), value: when },
            { key: 'actor', label: t('audit.actor'), value: <bdi>{event.actor.displayName ?? t('audit.system')}</bdi> },
            { key: 'actorType', label: t('audit.actorType'), value: v(event.actor.type) },
            { key: 'resource', label: t('audit.resource'), value: v(`${event.resourceType}${event.resourceId ? ` / ${event.resourceId}` : ''}`) },
            { key: 'document', label: t('audit.document'), value: v(event.documentId) },
            { key: 'outcome', label: t('audit.outcome'), value: t(`audit.outcome_${event.outcome}`) },
            { key: 'request', label: t('audit.requestId'), value: v(event.requestId) },
            { key: 'ip', label: t('audit.ip'), value: v(event.ip) },
            { key: 'seal', label: t('audit.sealSeq'), value: v(event.sealSeq) },
          ]}
        />
        <div>
          <h3 className="m-0 mb-1 text-sm font-medium text-ink">{t('audit.json')}</h3>
          {/* A scrollable region must be reachable by keyboard (axe: scrollable-region-focusable). */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
          <pre dir="ltr" tabIndex={0} className="m-0 p-3 bg-sunken border border-subtle rounded-control text-xs overflow-auto max-h-80" data-testid="audit-json">
            {JSON.stringify(event, null, 2)}
          </pre>
        </div>
      </div>
    </Dialog>
  );
}

/** Audit explorer A8 (`audit.read`, export with `audit.export`): filters, a virtualized table with cursor paging, the event drawer, CSV export and chain verification. */
export function AuditPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('audit.read');
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [pickerKey, setPickerKey] = useState(0);
  const [open, setOpen] = useState<AuditEvent | null>(null);
  const [exportId, setExportId] = useState<string | null>(null);
  const params = useMemo(() => paramsOf(applied), [applied]);

  const list = useInfiniteQuery({
    queryKey: ['/api/v1/audit', params],
    queryFn: ({ signal, pageParam }) => listAuditEvents({ ...params, limit: 200, ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed || access.isLoading,
  });
  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const exporter = useMutation({ mutationFn: () => exportAuditEvents(params), onSuccess: (e) => setExportId(e.id) });
  const verifier = useMutation({ mutationFn: () => verifyAuditChain() });
  const dt = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'short', timeStyle: 'medium' }), [i18n.language]);

  const columns = useMemo<DataTableColumn<AuditEvent>[]>(
    () => [
      { id: 'when', header: t('audit.when'), minWidth: 170, cell: (e) => <span className="whitespace-nowrap">{dt.format(new Date(e.occurredAt))}</span> },
      { id: 'action', header: t('audit.action'), isRowHeader: true, minWidth: 280, cell: (e) => <bdi dir="ltr" title={e.action} className="block truncate font-medium text-ink">{e.action}</bdi> },
      { id: 'actor', header: t('audit.actor'), minWidth: 140, cell: (e) => <bdi>{e.actor.displayName ?? t('audit.system')}</bdi> },
      { id: 'resource', header: t('audit.resource'), minWidth: 240, cell: (e) => <bdi dir="ltr">{e.resourceType}{e.resourceId ? ` / ${e.resourceId.slice(-8)}` : ''}</bdi> },
      {
        id: 'outcome',
        header: t('audit.outcome'),
        cell: (e) => (
          <StatusPill tone={e.outcome === 'success' ? 'success' : 'danger'} className="normal-case">
            {t(`audit.outcome_${e.outcome}`)}
          </StatusPill>
        ),
      },
    ],
    [t, dt],
  );

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setApplied(draft);
    setExportId(null);
  };
  const clear = () => {
    setDraft(EMPTY);
    setApplied(EMPTY);
    setPickerKey((k) => k + 1);
    setExportId(null);
  };
  const set = <K extends keyof Filters>(k: K) => (v: Filters[K]) => setDraft((d) => ({ ...d, [k]: v }));

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('audit.title')}
        actions={
          <>
            {access.can('audit.export') && (
              <Button onPress={() => exporter.mutate()} isPending={exporter.isPending}>
                <Icon name="download" />
                {t('audit.export')}
              </Button>
            )}
            <Button onPress={() => verifier.mutate()} isPending={verifier.isPending}>
              <Icon name="shield" />
              {t('audit.verify')}
            </Button>
          </>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('audit.intro')}</p>
      {verifier.data && <VerifyResult v={verifier.data} />}
      {verifier.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(verifier.error, t)}
        </Banner>
      )}
      {exporter.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(exporter.error, t)}
        </Banner>
      )}
      {exportId && <ExportStatus id={exportId} />}
      <form onSubmit={apply} role="search" aria-label={t('audit.filters')} className="flex flex-wrap items-start gap-3" noValidate>
        <PrincipalSearch key={pickerKey} label={t('audit.actor')} filter={(p) => p.type === 'user'} exclude={new Set()} value={draft.actor} onChange={set('actor')} className="w-56" />
        <TextField label={t('audit.action')} description={t('audit.actionHint')} value={draft.action} onChange={set('action')} className="w-56" />
        <TextField label={t('audit.resourceType')} value={draft.resourceType} onChange={set('resourceType')} className="w-40" />
        <TextField label={t('audit.resourceId')} value={draft.resourceId} onChange={set('resourceId')} className="w-56" />
        <TextField label={t('audit.from')} type="date" value={draft.from} onChange={set('from')} className="w-40" />
        <TextField label={t('audit.to')} type="date" value={draft.to} onChange={set('to')} className="w-40" />
        {/* Fields align by their labels (the Action hint hangs below its input); the buttons line up with the inputs. */}
        <div className="flex gap-3 pt-6">
          <Button type="submit" variant="primary">
            {t('audit.apply')}
          </Button>
          <Button onPress={clear}>{t('audit.clear')}</Button>
        </div>
      </form>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : rows.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="search" title={t('audit.emptyTitle')} description={t('audit.emptyBody')} />
        </div>
      ) : (
        <>
          <DataTable aria-label={t('audit.title')} columns={columns} rows={rows} getRowId={(e) => e.id} getRowText={(e) => e.action} virtualized height="28rem" onRowAction={(id) => setOpen(rows.find((r) => r.id === id) ?? null)} />
          <div className="flex items-center gap-3 text-sm text-muted">
            <span data-testid="audit-loaded">{t('audit.loaded', { count: rows.length })}</span>
            {list.hasNextPage && (
              <Button onPress={() => list.fetchNextPage()} isPending={list.isFetchingNextPage}>
                {t('audit.loadMore')}
              </Button>
            )}
          </div>
          <p className="m-0 text-xs text-muted">{t('audit.openHint')}</p>
        </>
      )}
      {open && <EventDrawer event={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
