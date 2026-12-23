import { claimTask, type ListTasksParams, type TaskOutput } from '@dms/api-client';
import {
  Banner,
  Button,
  DataTable,
  EmptyState,
  Icon,
  Link,
  Spinner,
  StatusPill,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  useToast,
  type DataTableColumn,
  type Selection,
} from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { documentHref } from '../viewer/paths';
import { BulkApproveDialog } from './BulkApproveDialog';
import { DelegateDialog } from './DelegateDialog';
import { invalidateTasks, isTaskClaimed, isTaskClosed, taskHref, useTaskList } from './queries';
import { Sla } from './Sla';

const VIEWS = ['mine', 'queue', 'completed', 'all'] as const;
type View = (typeof VIEWS)[number];

const paramsFor = (view: View): ListTasksParams =>
  view === 'completed'
    ? { view: 'mine', status: 'completed', limit: 100 }
    : { view, status: view === 'all' ? 'all' : 'open', limit: 100 };

/** Who the task waits for: the group or role, the person, and the claimer when it was taken. */
export function Assignee({ task }: { task: TaskOutput }) {
  const { t } = useTranslation();
  const name = task.assignee.displayName ?? t('tasks.someone');
  return (
    <span className="inline-flex flex-col">
      <span className="inline-flex items-center gap-1">
        <Icon
          name={task.assignee.type === 'user' ? 'user' : 'users'}
          size={14}
          className="text-muted"
        />
        <bdi>{name}</bdi>
      </span>
      {task.claimedBy && task.assignee.type !== 'user' && (
        <span className="text-xs text-muted">
          {task.claimedByMe
            ? t('tasks.claimedByYou')
            : t('tasks.claimedBy', { name: task.claimedBy.displayName ?? t('tasks.someone') })}
        </span>
      )}
    </span>
  );
}

/**
 * Task inbox S16 (T12.40): **Mine** (assigned to me or claimed by me), **Queue** (group and role tasks nobody took yet; Claim moves one to
 * Mine), **Completed** and **All**. Title, document, step, assignee, due date with its SLA text and icon. `task.updated` on the realtime
 * stream refreshes the lists and the sidebar counts (and every 30 s as a fallback).
 */
export function TaskInboxPage() {
  const { t } = useTranslation();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  const raw = search.get('view') as View | null;
  const view: View = raw && VIEWS.includes(raw) ? raw : 'mine';
  const list = useTaskList(paramsFor(view));
  // Counts ignore the filters, so they are the same whatever tab is shown.
  const counts = list.data?.counts;
  const [selected, setSelected] = useState<Selection>(new Set());
  const [delegating, setDelegating] = useState<TaskOutput | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const items = list.data?.items;
  const selectedTasks = useMemo(
    () => (items ?? []).filter((x) => selected === 'all' || selected.has(x.id)),
    [items, selected],
  );

  const claim = useMutation({
    mutationFn: (task: TaskOutput) => claimTask(task.id),
    onSuccess: (_d, task) => {
      toast({ tone: 'success', title: t('tasks.claimed', { title: task.title }) });
      setSearch({ view: 'mine' }, { replace: true });
    },
    onError: (e, task) =>
      toast({
        tone: 'danger',
        title: isTaskClaimed(e)
          ? t('tasks.claimTaken', { title: task.title })
          : isTaskClosed(e)
            ? t('tasks.closedTitle')
            : t('tasks.claimFailed', { title: task.title }),
        description: problemMessage(e, t),
      }),
    onSettled: () => void invalidateTasks(qc),
  });

  const columns = useMemo<DataTableColumn<TaskOutput>[]>(
    () => [
      {
        id: 'title',
        header: t('tasks.columnTask'),
        isRowHeader: true,
        sortValue: (x) => x.title,
        cell: (x) => (
          <Link href={taskHref(x.id)}>
            <bdi>{x.title}</bdi>
          </Link>
        ),
      },
      {
        id: 'document',
        header: t('tasks.columnDocument'),
        sortValue: (x) => x.documentName,
        cell: (x) => (
          <span className="inline-flex items-center gap-2">
            <Icon name="document" size={16} className="text-muted shrink-0" />
            <Link href={documentHref(x.documentId)}>
              <bdi>{x.documentName}</bdi>
            </Link>
          </span>
        ),
      },
      {
        id: 'step',
        header: t('tasks.columnStep'),
        sortValue: (x) => `${x.workflow.name} ${x.workflow.runNo}`,
        cell: (x) => (
          <span className="text-fg">
            <bdi>{x.workflow.name}</bdi> <span className="text-muted">#{x.workflow.runNo}</span>
          </span>
        ),
      },
      {
        id: 'assignee',
        header: t('tasks.columnAssignee'),
        sortValue: (x) => x.assignee.displayName ?? '',
        cell: (x) => <Assignee task={x} />,
      },
      {
        id: 'due',
        header: t('tasks.columnDue'),
        sortValue: (x) => x.dueAt ?? '9999',
        cell: (x) =>
          x.status === 'open' ? (
            <Sla
              dueAt={x.dueAt}
              dueInMs={x.dueInMs}
              overdue={x.overdue}
              slaState={x.slaState}
              escalatedTo={x.escalatedTo}
              escalatedAt={x.escalatedAt}
            />
          ) : (
            <StatusPill
              tone={x.outcome === 'reject' ? 'danger' : 'success'}
              className="normal-case"
            >
              {x.outcomes.find((o) => o.key === x.outcome)?.label ?? t(`tasks.status.${x.status}`)}
            </StatusPill>
          ),
      },
      {
        id: 'actions',
        header: t('tasks.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (x) => (
          <span className="flex gap-2">
            {x.canClaim && (
              <Button
                onPress={() => claim.mutate(x)}
                aria-label={t('tasks.claimTask', { title: x.title })}
              >
                {t('tasks.claim')}
              </Button>
            )}
            {x.canDelegate && x.status === 'open' && (
              <Button
                onPress={() => setDelegating(x)}
                aria-label={t('tasks.delegateTask', { title: x.title })}
              >
                {t('tasks.delegate')}
              </Button>
            )}
            <Button
              variant="primary"
              onPress={() => void navigate(taskHref(x.id))}
              aria-label={t('tasks.openTask', { title: x.title })}
            >
              {t('tasks.open')}
            </Button>
          </span>
        ),
      },
    ],
    [t, claim, navigate],
  );

  const tabLabel = (v: View) => {
    const n = v === 'mine' ? counts?.mine : v === 'queue' ? counts?.queue : undefined;
    return n === undefined ? t(`tasks.view.${v}`) : `${t(`tasks.view.${v}`)} ${n}`;
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('tasks.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('tasks.intro')}</p>
      {!!counts?.overdue && (
        <Banner tone="warning" title={t('tasks.overdueBanner', { count: counts.overdue })}>
          {t('tasks.overdueBody')}
        </Banner>
      )}
      <Tabs
        selectedKey={view}
        onSelectionChange={(k) =>
          setSearch(k === 'mine' ? {} : { view: String(k) }, { replace: true })
        }
      >
        <TabList aria-label={t('tasks.views')}>
          {VIEWS.map((v) => (
            <Tab key={v} id={v} data-testid={`tasks-tab-${v}`}>
              {tabLabel(v)}
            </Tab>
          ))}
        </TabList>
        {VIEWS.map((v) => (
          <TabPanel key={v} id={v} className="pt-3">
            {list.isPending ? (
              <Spinner label={t('app.loading')} />
            ) : list.error ? (
              <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
            ) : list.data.items.length === 0 ? (
              <div className="bg-surface border border-subtle rounded-card">
                <EmptyState
                  icon="check"
                  title={t(`tasks.empty.${v}Title`)}
                  description={t(`tasks.empty.${v}Body`)}
                />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {v === 'mine' && (
                  <div className="flex items-center gap-3">
                    <Button
                      variant="primary"
                      isDisabled={selectedTasks.length === 0}
                      onPress={() => setBulkOpen(true)}
                      data-testid="bulk-approve"
                    >
                      {t('tasks.bulk.action', { count: selectedTasks.length })}
                    </Button>
                    <span className="text-xs text-muted">{t('tasks.bulk.hint')}</span>
                  </div>
                )}
              <DataTable
                aria-label={t(`tasks.view.${v}`)}
                {...(v === 'mine'
                  ? {
                      selectionMode: 'multiple' as const,
                      showCheckboxes: true,
                      selectedKeys: selected,
                      onSelectionChange: setSelected,
                    }
                  : {})}
                columns={columns}
                rows={list.data.items}
                getRowId={(x) => x.id}
                getRowText={(x) => x.title}
                defaultSortDescriptor={{ column: 'due', direction: 'ascending' }}
              />
              </div>
            )}
          </TabPanel>
        ))}
      </Tabs>
      {delegating && (
        <DelegateDialog task={delegating} onClose={() => setDelegating(null)} />
      )}
      {bulkOpen && (
        <BulkApproveDialog
          tasks={selectedTasks}
          onClose={() => setBulkOpen(false)}
          onDone={() => setSelected(new Set())}
        />
      )}
    </div>
  );
}
