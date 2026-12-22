import {
  disableWorkflowDef,
  enableWorkflowDef,
  getGetWorkflowDefQueryKey,
  getListWorkflowDefsQueryKey,
  getWorkflowDef,
  listWorkflowDefs,
  type WorkflowDefSummaryOutput,
} from '@dms/api-client';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Icon,
  Spinner,
  StatusPill,
  useToast,
  type DataTableColumn,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { intlLocale } from '../../app/i18n';

interface StepJson {
  type: 'task' | 'parallel' | 'end';
  name?: string;
  title?: string;
  assignee?: { type: string; id?: string; expr?: unknown };
  dueIn?: string;
  mode?: string;
  tasks?: Array<{ key: string; title?: string; assignee?: { type: string; id?: string } }>;
  outcomes?: Record<string, { label: string; next: unknown; commentRequired?: boolean }>;
  approve?: string;
  reject?: string;
  result?: string;
}

/** "step manager" for a plain next step; "step manager if {condition}, else step approved" for a list. */
function nextText(next: unknown, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (typeof next === 'string') return next;
  if (!Array.isArray(next)) return '';
  return next
    .map((e: { when?: unknown; next: string }) =>
      e.when === undefined
        ? t('workflow.admin.otherwise', { next: e.next })
        : t('workflow.admin.when', { when: JSON.stringify(e.when), next: e.next }),
    )
    .join('; ');
}

/** The steps of one version, read only (A6): key, kind, who, SLA and where each outcome leads. */
function StepsDialog({ def, onClose }: { def: WorkflowDefSummaryOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const one = useQuery({
    queryKey: getGetWorkflowDefQueryKey(def.id),
    queryFn: ({ signal }) => getWorkflowDef(def.id, undefined, signal),
  });
  const steps = Object.entries((one.data?.definition.steps ?? {}) as Record<string, StepJson>);
  const start = one.data?.definition.start as string | undefined;
  return (
    <Dialog
      title={t('workflow.admin.stepsTitle', { name: def.name, version: def.version })}
      isOpen
      size="lg"
      onOpenChange={(open) => !open && onClose()}
      actions={(close) => <Button onPress={close}>{t('items.close')}</Button>}
    >
      {one.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : one.error ? (
        <Banner tone="danger">{problemMessage(one.error, t)}</Banner>
      ) : (
        <ol
          className="m-0 p-0 list-none flex flex-col gap-3"
          aria-label={t('workflow.admin.steps')}
          data-testid="workflow-steps"
        >
          {steps.map(([key, s]) => (
            <li key={key} className="border border-subtle rounded-card p-3 flex flex-col gap-1">
              <p className="m-0 text-ink font-semibold">
                <bdi>{s.name ?? key}</bdi> <span className="text-muted font-normal">({key})</span>
                {key === start && (
                  <span className="ms-2">
                    <StatusPill className="normal-case">{t('workflow.admin.first')}</StatusPill>
                  </span>
                )}
              </p>
              <p className="m-0 text-sm text-fg">{t(`workflow.admin.type.${s.type}`)}</p>
              {s.type === 'task' && (
                <>
                  <p className="m-0 text-sm text-fg">
                    {t('workflow.admin.assignee')}: {s.assignee?.type}
                    {s.assignee?.id ? ` ${s.assignee.id}` : ''}
                    {s.dueIn ? ` · ${t('workflow.admin.dueIn')}: ${s.dueIn}` : ''}
                  </p>
                  <ul className="m-0 ps-5 text-sm text-fg">
                    {Object.entries(s.outcomes ?? {}).map(([ok, o]) => (
                      <li key={ok}>
                        <strong>{o.label}</strong>
                        {o.commentRequired
                          ? ` (${t('workflow.admin.commentRequired')})`
                          : ''} → {nextText(o.next, t)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {s.type === 'parallel' && (
                <p className="m-0 text-sm text-fg">
                  {t('workflow.admin.parallel', {
                    mode: s.mode ?? '',
                    count: s.tasks?.length ?? 0,
                    approve: s.approve ?? '',
                    reject: s.reject ?? '',
                  })}
                </p>
              )}
              {s.type === 'end' && (
                <p className="m-0 text-sm text-fg">
                  {t('workflow.admin.result', { result: s.result ?? '' })}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </Dialog>
  );
}

/** Admin → Workflows A6 (T12.43, `admin.workflows`): the definitions with version, trigger and state; enable / disable; steps read only. */
export function AdminWorkflowsPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.workflows');
  const qc = useQueryClient();
  const { toast } = useToast();
  const [viewing, setViewing] = useState<WorkflowDefSummaryOutput | null>(null);
  const params = { versions: 'all' as const, limit: 200 };
  const list = useQuery({
    queryKey: getListWorkflowDefsQueryKey(params),
    queryFn: ({ signal }) => listWorkflowDefs(params, undefined, signal),
    enabled: allowed || access.isLoading,
  });
  const date = useMemo(
    () => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }),
    [i18n.language],
  );

  const toggle = useMutation({
    mutationFn: (d: WorkflowDefSummaryOutput) =>
      d.enabled ? disableWorkflowDef(d.id) : enableWorkflowDef(d.id),
    onSuccess: (r) =>
      toast({
        tone: 'success',
        title: r.enabled
          ? t('workflow.admin.enabledToast', { name: r.name, version: r.version })
          : t('workflow.admin.disabledToast', { name: r.name, version: r.version }),
      }),
    onError: (e, d) =>
      toast({
        tone: 'danger',
        title: t('workflow.admin.toggleFailed', { name: d.name }),
        description: problemMessage(e, t),
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['/api/v1/workflow-defs'] }),
  });

  const columns = useMemo<DataTableColumn<WorkflowDefSummaryOutput>[]>(
    () => [
      {
        id: 'name',
        header: t('workflow.admin.columnName'),
        isRowHeader: true,
        sortValue: (d) => `${d.name}-${String(1000 - d.version)}`,
        cell: (d) => (
          <span className="flex flex-col">
            <bdi className="text-ink font-medium">{d.name}</bdi>
            <span className="text-xs text-muted">{d.key}</span>
          </span>
        ),
      },
      {
        id: 'version',
        header: t('workflow.admin.columnVersion'),
        sortValue: (d) => d.version,
        cell: (d) => `v${d.version}`,
      },
      {
        id: 'trigger',
        header: t('workflow.admin.columnTrigger'),
        cell: (d) =>
          d.autoStart
            ? t('workflow.admin.triggerAuto', {
                template: d.triggerTemplateKey ?? t('workflow.admin.anyTemplate'),
              })
            : t('workflow.admin.triggerManual'),
      },
      {
        id: 'steps',
        header: t('workflow.admin.columnSteps'),
        sortValue: (d) => d.stepCount,
        cell: (d) => d.stepCount,
      },
      {
        id: 'created',
        header: t('workflow.admin.columnCreated'),
        sortValue: (d) => d.createdAt,
        cell: (d) => date.format(new Date(d.createdAt)),
      },
      {
        id: 'enabled',
        header: t('workflow.admin.columnState'),
        sortValue: (d) => String(d.enabled),
        cell: (d) =>
          d.enabled ? (
            <StatusPill tone="success" icon="check" className="normal-case">
              {t('workflow.admin.enabled')}
            </StatusPill>
          ) : (
            <StatusPill className="normal-case">{t('workflow.admin.disabled')}</StatusPill>
          ),
      },
      {
        id: 'actions',
        header: t('workflow.admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (d) => (
          <span className="flex gap-2">
            <Button
              onPress={() => setViewing(d)}
              aria-label={t('workflow.admin.viewSteps', { name: d.name, version: d.version })}
            >
              <Icon name="document" />
              {t('workflow.admin.viewStepsShort')}
            </Button>
            <Button
              onPress={() => toggle.mutate(d)}
              isDisabled={toggle.isPending}
              aria-label={
                d.enabled
                  ? t('workflow.admin.disable', { name: d.name, version: d.version })
                  : t('workflow.admin.enable', { name: d.name, version: d.version })
              }
            >
              {d.enabled ? t('workflow.admin.disableShort') : t('workflow.admin.enableShort')}
            </Button>
          </span>
        ),
      },
    ],
    [t, date, toggle],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('workflow.admin.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('workflow.admin.intro')}</p>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState
            icon="activity"
            title={t('workflow.admin.emptyTitle')}
            description={t('workflow.admin.emptyBody')}
          />
        </div>
      ) : (
        <DataTable
          aria-label={t('workflow.admin.title')}
          columns={columns}
          rows={list.data.items}
          getRowId={(d) => d.id}
          getRowText={(d) => `${d.name} v${d.version}`}
          defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
        />
      )}
      {viewing && <StepsDialog def={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
