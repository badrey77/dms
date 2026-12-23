import {
  createDisposition,
  listRetentionDue,
  sweepRetention,
  type CreateDispositionResultOutput,
  type RetentionDueItemOutput,
  type RetentionSweepResultOutput,
} from '@dms/api-client';
import { Banner, Button, DataTable, Dialog, EmptyState, Icon, Link, Option, Select, Spinner, StatusPill, TextField, useToast, type DataTableColumn, type Selection } from '@dms/ui';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { useDebounced } from '../permissions/PrincipalSearch';
import { dispositionReasonText } from './guards';

type StateFilter = 'all' | 'eligible' | 'held';

/** A list of skipped documents with the translated reason (batch creation result and sweep dry run). */
function SkippedList({ label, items }: { label: string; items: Array<{ documentId: string; name?: string | null; reason: RetentionDueItemOutput['excluded'] }> }) {
  const { t, i18n } = useTranslation();
  if (items.length === 0) return null;
  return (
    <ul className="m-0 ps-5 text-sm text-fg" aria-label={label} data-testid="skipped-list">
      {items.map((i) => (
        <li key={i.documentId}>
          <bdi className="font-medium">{i.name ?? i.documentId}</bdi>: {dispositionReasonText(t, i18n.language, i.reason)}
        </li>
      ))}
    </ul>
  );
}

function SweepDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const sweep = useMutation({ mutationFn: () => sweepRetention({ dryRun: true }) });
  const result: RetentionSweepResultOutput | undefined = sweep.data;
  return (
    <Dialog title={t('records.dueList.sweepTitle')} isOpen onOpenChange={(o) => !o && onClose()} size="lg" actions={(close) => <Button onPress={close}>{t('items.close')}</Button>}>
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-fg">{t('records.dueList.sweepBody')}</p>
        {!result && (
          <div>
            <Button variant="primary" onPress={() => sweep.mutate()} isPending={sweep.isPending}>
              {t('records.dueList.sweepRun')}
            </Button>
          </div>
        )}
        {sweep.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(sweep.error, t)}
          </Banner>
        )}
        {result && (
          <div data-testid="sweep-result" className="flex flex-col gap-2">
            <p className="m-0 text-sm text-ink">{t('records.dueList.sweepResult', { scanned: result.scanned, eligible: result.eligible, held: result.held, batched: result.alreadyBatched })}</p>
            <SkippedList label={t('records.dueList.excluded')} items={result.excluded} />
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Records > Retention due S20 (`records.manage`): documents past their due date, the legal-hold exclusions, and the proposal of a disposition batch. */
export function DuePage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('records.manage');
  const qc = useQueryClient();
  const { toast } = useToast();
  const [state, setState] = useState<StateFilter>('all');
  const [q, setQ] = useState('');
  const query = useDebounced(q.trim());
  const [selected, setSelected] = useState<Selection>(new Set());
  const [sweeping, setSweeping] = useState(false);
  const [created, setCreated] = useState<CreateDispositionResultOutput | null>(null);
  const num = useMemo(() => new Intl.NumberFormat(intlLocale(i18n.language)), [i18n.language]);
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }), [i18n.language]);

  const list = useInfiniteQuery({
    queryKey: ['/api/v1/retention/due', state, query],
    queryFn: ({ signal, pageParam }) => listRetentionDue({ limit: 100, ...(state !== 'all' ? { state } : {}), ...(query ? { q: query } : {}), ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: allowed || access.isLoading,
  });
  const rows = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const totals = list.data?.pages[0]?.totals;
  const ids = selected === 'all' ? rows.map((r) => r.documentId) : [...selected].map(String);

  const create = useMutation({
    mutationFn: (body: { documentIds: string[] } | { all: true }) => createDisposition(body),
    onSuccess: async (r) => {
      setCreated(r);
      setSelected(new Set());
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention/due'] });
      await qc.invalidateQueries({ queryKey: ['/api/v1/dispositions'] });
      toast({ tone: 'success', title: t('records.dueList.createdToast', { code: r.code, count: r.itemCount }) });
    },
  });

  const columns = useMemo<DataTableColumn<RetentionDueItemOutput>[]>(
    () => [
      { id: 'name', header: t('records.dueList.document'), isRowHeader: true, minWidth: 220, sortValue: (r) => r.name, cell: (r) => <bdi className="font-medium text-ink">{r.name}</bdi> },
      { id: 'schedule', header: t('records.dueList.schedule'), sortValue: (r) => r.scheduleCode, cell: (r) => <bdi>{r.scheduleCode}</bdi> },
      { id: 'start', header: t('records.dueList.start'), sortValue: (r) => r.startAt ?? '', cell: (r) => (r.startAt ? date.format(new Date(r.startAt)) : '—') },
      { id: 'due', header: t('records.dueList.dueAt'), sortValue: (r) => r.dueAt, cell: (r) => date.format(new Date(r.dueAt)) },
      {
        id: 'flags',
        header: t('records.dueList.flags'),
        minWidth: 200,
        cell: (r) => (
          <span className="inline-flex flex-nowrap gap-1 whitespace-nowrap">
            {r.isRecord && (
              <StatusPill tone="records" icon="lock" className="normal-case">
                {t('status.record')}
              </StatusPill>
            )}
            {r.held && (
              <StatusPill tone="records" icon="shield" className="normal-case">
                {t('status.legalHold')}
              </StatusPill>
            )}
          </span>
        ),
      },
      {
        id: 'state',
        header: t('records.dueList.state'),
        minWidth: 260,
        cell: (r) => {
          const why = r.excluded ? dispositionReasonText(t, i18n.language, r.excluded) : r.batch ? t('records.disp.reason.IN_BATCH', { code: r.batch.code }) : null;
          return why ? <span className="text-sm text-fg">{why}</span> : <span className="text-sm text-muted">{t('records.dueList.eligible')}</span>;
        },
      },
    ],
    [t, i18n.language, date],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('records.dueList.title')}
        actions={
          <Button onPress={() => setSweeping(true)}>
            <Icon name="activity" />
            {t('records.dueList.sweep')}
          </Button>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('records.dueList.intro')}</p>
      {totals && (
        <p className="m-0 text-sm text-ink" data-testid="due-totals">
          {t('records.dueList.totals', { due: num.format(totals.due), eligible: num.format(totals.eligible), held: num.format(totals.held), inBatch: num.format(totals.inBatch) })}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Select label={t('records.dueList.filterState')} selectedKey={state} onSelectionChange={(k) => { setState(String(k) as StateFilter); setSelected(new Set()); }} className="w-48">
          {(['all', 'eligible', 'held'] as const).map((s) => (
            <Option key={s} id={s} textValue={t(`records.dueList.state_${s}`)}>
              {t(`records.dueList.state_${s}`)}
            </Option>
          ))}
        </Select>
        <TextField label={t('records.dueList.search')} value={q} onChange={setQ} className="w-64" />
        <span className="ms-auto flex gap-2">
          <Button variant="primary" isDisabled={ids.length === 0} isPending={create.isPending} onPress={() => create.mutate({ documentIds: ids })}>
            {t('records.dueList.create', { count: ids.length })}
          </Button>
          <Button isDisabled={!totals || totals.eligible === 0} isPending={create.isPending} onPress={() => create.mutate({ all: true })}>
            {t('records.dueList.createAll')}
          </Button>
        </span>
      </div>
      {create.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(create.error, t)}
          <SkippedList label={t('records.dueList.skipped')} items={((create.error as { problem?: { skipped?: never[] } }).problem?.skipped ?? []) as never} />
        </Banner>
      )}
      {created && (
        <Banner tone="success" title={t('records.dueList.createdTitle', { code: created.code })} data-testid="batch-created">
          <span className="flex flex-col gap-1">
            <span>
              {t(created.status === 'pending_approval' ? 'records.dueList.createdPending' : 'records.dueList.createdAuto', { count: created.itemCount })}{' '}
              <Link href={`/records/dispositions/${created.id}`}>{t('records.dueList.openBatch', { code: created.code })}</Link>
            </span>
            {created.skipped.length > 0 && <span>{t('records.dueList.skipped')}</span>}
            <SkippedList label={t('records.dueList.skipped')} items={created.skipped} />
          </span>
        </Banner>
      )}
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : rows.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="check" title={t('records.dueList.emptyTitle')} description={t('records.dueList.emptyBody')} />
        </div>
      ) : (
        <>
          <DataTable
            aria-label={t('records.dueList.title')}
            columns={columns}
            rows={rows}
            getRowId={(r) => r.documentId}
            getRowText={(r) => r.name}
            selectionMode="multiple"
            showCheckboxes
            selectedKeys={selected}
            onSelectionChange={setSelected}
            defaultSortDescriptor={{ column: 'due', direction: 'ascending' }}
          />
          {list.hasNextPage && (
            <div>
              <Button onPress={() => list.fetchNextPage()} isPending={list.isFetchingNextPage}>
                {t('records.dueList.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
      {sweeping && <SweepDialog onClose={() => setSweeping(false)} />}
    </div>
  );
}
