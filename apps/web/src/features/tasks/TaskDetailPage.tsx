import {
  addTaskComment,
  claimTask,
  completeTask,
  releaseTask,
  type TaskDetailOutput,
  type ViewMode,
} from '@dms/api-client';
import {
  Banner,
  Button,
  ErrorState,
  Icon,
  KeyValueList,
  Link,
  Spinner,
  StatusPill,
  TextAreaField,
  useToast,
} from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { isApiError } from '@dms/api-client';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, useDocument } from '../documents/queries';
import { usePreferences } from '../settings/preferences';
import { DocumentViewer } from '../viewer/DocumentViewer';
import { RedactionGate } from '../viewer/DocumentPage';
import { documentHref } from '../viewer/paths';
import { RedactionProvider } from '../viewer/redaction/RedactionContext';
import { HistoryList, useOutcomeLabel } from '../workflow/History';
import {
  invalidateTasks,
  invalidateWorkflowsOf,
  isCommentRequired,
  isTaskClaimed,
  isTaskClosed,
  setTaskDetail,
  useTask,
} from './queries';
import { DelegateDialog } from './DelegateDialog';
import { Sla } from './Sla';
import { intlLocale } from '../../app/i18n';

/** A metadata value as text: money as "4 800 EUR", lists joined, anything else as is. */
function fieldText(v: unknown, locale: string): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'object' && v !== null && 'amount' in v) {
    const m = v as { amount: number; currency?: string };
    return `${m.amount.toLocaleString(locale)} ${m.currency ?? ''}`.trim();
  }
  if (Array.isArray(v)) return v.map((x) => fieldText(x, locale)).join(', ');
  return String(v);
}

const humanize = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

type Conflict = 'claimed' | 'closed' | null;

/**
 * Task detail S17 (T12.41): the document embedded (the same viewer as the document page), a metadata summary, claim / release for group
 * tasks, the outcome buttons the step defines (a comment field that outcomes with `commentRequired` insist on, also when the server answers
 * 422 COMMENT_REQUIRED), the comments thread and the history of the run. 409 TASK_CLAIMED (someone else took it) and TASK_CLOSED (it ended
 * meanwhile) turn into banners and a refreshed task.
 */
export function TaskDetailPage() {
  const { taskId = '' } = useParams();
  const { t, i18n } = useTranslation();
  const query = useTask(taskId);
  const task = query.data;
  if (query.isPending) return <Spinner label={t('app.loading')} />;
  if (query.error || !task) {
    const missing = isApiError(query.error) && query.error.status === 404;
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title={t('tasks.title')} />
        <ErrorState
          title={missing ? t('tasks.notFoundTitle') : t('tasks.loadFailed')}
          description={missing ? t('tasks.notFoundBody') : problemMessage(query.error, t)}
        />
        <Link href="/tasks">{t('tasks.backToInbox')}</Link>
      </div>
    );
  }
  void i18n;
  return <TaskDetail key={task.id} task={task} />;
}

function TaskDetail({ task }: { task: TaskDetailOutput }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const outcomeLabel = useOutcomeLabel();
  const { preferences } = usePreferences();
  const doc = useDocument(task.documentId);
  const [comment, setComment] = useState('');
  const [needs, setNeeds] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict>(null);
  const [view, setView] = useState<ViewMode | null>(null);
  const [delegating, setDelegating] = useState(false);
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  const open = task.status === 'open';

  const refresh = () => {
    void invalidateTasks(qc);
    void invalidateWorkflowsOf(qc, task.documentId);
    void invalidateDocument(qc, task.documentId);
  };
  const fail = (e: unknown, title: string) => {
    if (isTaskClaimed(e)) setConflict('claimed');
    else if (isTaskClosed(e)) setConflict('closed');
    else toast({ tone: 'danger', title, description: problemMessage(e, t) });
    refresh();
  };

  const claim = useMutation({
    mutationFn: () => claimTask(task.id),
    onSuccess: (d) => {
      setTaskDetail(qc, d);
      setConflict(null);
      toast({ tone: 'success', title: t('tasks.claimed', { title: task.title }) });
      refresh();
    },
    onError: (e) => fail(e, t('tasks.claimFailed', { title: task.title })),
  });
  const release = useMutation({
    mutationFn: () => releaseTask(task.id),
    onSuccess: (d) => {
      setTaskDetail(qc, d);
      toast({ tone: 'success', title: t('tasks.released', { title: task.title }) });
      refresh();
    },
    onError: (e) => fail(e, t('tasks.releaseFailed', { title: task.title })),
  });
  const addComment = useMutation({
    mutationFn: (body: string) => addTaskComment(task.id, { body }),
    onSuccess: () => {
      setComment('');
      setNeeds(null);
      void qc.invalidateQueries({ queryKey: [`/api/v1/tasks/${task.id}`] });
    },
    onError: (e) =>
      toast({ tone: 'danger', title: t('tasks.commentFailed'), description: problemMessage(e, t) }),
  });
  const complete = useMutation({
    mutationFn: (outcome: string) =>
      completeTask(task.id, { outcome, ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    onSuccess: (d, outcome) => {
      setTaskDetail(qc, d);
      toast({
        tone: 'success',
        title: t('tasks.completed', { title: task.title, outcome: outcomeLabel(outcome) }),
      });
      refresh();
      void navigate('/tasks');
    },
    onError: (e, outcome) => {
      if (isCommentRequired(e)) setNeeds(outcome);
      else fail(e, t('tasks.completeFailed', { title: task.title }));
    },
  });

  const decide = (outcome: string) => {
    const o = task.outcomes.find((x) => x.key === outcome);
    if (o?.commentRequired && !comment.trim()) {
      setNeeds(outcome); // blocks the submit and says why (the server would answer 422 COMMENT_REQUIRED)
      return;
    }
    setNeeds(null);
    complete.mutate(outcome);
  };
  const submit = (e: FormEvent) => e.preventDefault();

  const needLabel = needs ? (task.outcomes.find((o) => o.key === needs)?.label ?? needs) : '';
  const required = task.outcomes.filter((o) => o.commentRequired).map((o) => o.label);
  const busy = complete.isPending || claim.isPending || release.isPending;
  const d = doc.data?.data;
  const viewing = d?.currentVersion ?? null;
  const fields = Object.entries(task.document.fields ?? {});

  return (
    <div className="flex flex-col gap-3 min-h-0" data-testid="task-detail">
      <PageHeader
        title={task.title}
        before={
          <Link href="/tasks" className="inline-flex items-center gap-1 text-sm w-fit">
            <Icon name="arrow-left" size={14} />
            {t('tasks.backToInbox')}
          </Link>
        }
        actions={
          <span data-testid="task-status">
            <StatusPill
              tone={open ? 'primary' : task.outcome === 'reject' ? 'danger' : 'success'}
              className="normal-case"
            >
              {t(`tasks.status.${task.status}`)}
            </StatusPill>
          </span>
        }
      />
      <div className="flex gap-4 min-h-0 flex-col lg:flex-row">
        <section
          aria-label={t('viewer.document')}
          className="flex-1 min-w-0 bg-surface border border-subtle rounded-card overflow-hidden h-[28rem] lg:h-[calc(100vh-12rem)]"
          data-testid="task-document"
        >
          {d && viewing && (viewing.pageCount ?? 0) > 0 ? (
            <RedactionProvider documentId={d.id} versionNo={viewing.versionNo} rights={d.rights}>
              <RedactionGate rights={d.rights}>
                <DocumentViewer
                  key={`${d.id}:${viewing.versionNo}`}
                  documentId={d.id}
                  documentName={d.name}
                  versionNo={viewing.versionNo}
                  pageCount={viewing.pageCount ?? 0}
                  mime={viewing.mime ?? null}
                  initialPage={1}
                  onPageChange={() => undefined}
                  view={view ?? preferences.viewer.defaultMode}
                  onViewChange={setView}
                />
              </RedactionGate>
            </RedactionProvider>
          ) : doc.isPending ? (
            <Spinner label={t('viewer.loading')} />
          ) : (
            <ErrorState
              icon="image"
              title={t('viewer.noPagesTitle')}
              description={t('viewer.noPagesBody')}
            />
          )}
        </section>

        <aside
          aria-label={t('tasks.panel')}
          className="lg:w-[26rem] shrink-0 bg-surface border border-subtle rounded-card overflow-auto p-4 flex flex-col gap-4 lg:h-[calc(100vh-12rem)]"
        >
          <div className="flex flex-col gap-1">
            <p className="m-0 text-sm text-fg">
              <bdi>{task.workflow.name}</bdi> · {t('tasks.run', { n: task.workflow.runNo })}
            </p>
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted">{t('tasks.columnDue')}:</span>
              <Sla
                dueAt={task.dueAt}
                dueInMs={task.dueInMs}
                overdue={task.overdue}
                slaState={task.slaState}
                escalatedTo={task.escalatedTo}
                escalatedAt={task.escalatedAt}
                showEscalation
                closed={!open}
              />
            </div>
            <p className="m-0 text-sm text-fg">
              {t('tasks.columnAssignee')}:{' '}
              <bdi>{task.assignee.displayName ?? t('tasks.someone')}</bdi>
              {task.claimedBy &&
                ` · ${task.claimedByMe ? t('tasks.claimedByYou') : t('tasks.claimedBy', { name: task.claimedBy.displayName ?? t('tasks.someone') })}`}
            </p>
            {task.delegatedFrom && (
              <p className="m-0 text-sm text-fg" data-testid="task-delegated-from">
                {t('tasks.delegatedFrom', { name: task.delegatedFrom.displayName ?? t('tasks.someone') })}
              </p>
            )}
          </div>

          {conflict === 'claimed' && (
            <Banner tone="warning" role="alert" title={t('tasks.conflictClaimedTitle')}>
              {t('tasks.conflictClaimedBody', {
                name: task.claimedBy?.displayName ?? t('tasks.someone'),
              })}
            </Banner>
          )}
          {(conflict === 'closed' || (!open && conflict === null)) && (
            <div data-testid="task-closed">
              <Banner
                tone={conflict === 'closed' ? 'warning' : 'info'}
                role={conflict === 'closed' ? 'alert' : undefined}
                title={t('tasks.closedTitle')}
              >
                {task.status === 'completed'
                  ? t('tasks.closedCompleted', {
                      name: task.completedBy?.displayName ?? t('tasks.someone'),
                      outcome: outcomeLabel(task.outcome),
                      time: task.completedAt ? date.format(new Date(task.completedAt)) : '',
                    })
                  : task.instanceStatus === 'cancelled'
                    ? t('tasks.closedCancelled')
                    : t('tasks.closedBody')}
              </Banner>
            </div>
          )}
          {open && !task.canComplete && !task.canClaim && !conflict && (
            <Banner tone="info">
              {task.claimedBy && !task.claimedByMe
                ? t('tasks.heldByOther', { name: task.claimedBy.displayName ?? t('tasks.someone') })
                : t('tasks.notAssignee')}
            </Banner>
          )}

          <section aria-labelledby="task-meta" className="flex flex-col gap-1">
            <h2 id="task-meta" className="m-0 label-mono text-muted">
              {t('tasks.documentSummary')}
            </h2>
            <KeyValueList
              items={[
                {
                  key: 'name',
                  label: t('viewer.name'),
                  value: <Link href={documentHref(task.documentId)}>{task.document.name}</Link>,
                },
                {
                  key: 'status',
                  label: t('viewer.status'),
                  value: t(`status.lifecycle.${task.document.status}`, {
                    defaultValue: task.document.status,
                  }),
                },
                ...(task.document.templateName
                  ? [
                      {
                        key: 'template',
                        label: t('tasks.template'),
                        value: task.document.templateName,
                      },
                    ]
                  : []),
                ...fields.map(([k, v]) => ({
                  key: `f-${k}`,
                  label: humanize(k),
                  value: fieldText(v, intlLocale(i18n.language)),
                })),
              ]}
            />
          </section>

          {open && (
            <section aria-labelledby="task-decide" className="flex flex-col gap-3">
              <h2 id="task-decide" className="m-0 label-mono text-muted">
                {t('tasks.decision')}
              </h2>
              {task.canClaim && (
                <div className="flex flex-col gap-1">
                  <Button onPress={() => claim.mutate()} isDisabled={busy}>
                    {t('tasks.claim')}
                  </Button>
                  <span className="text-xs text-muted">{t('tasks.claimHint')}</span>
                </div>
              )}
              {task.claimedByMe && task.assignee.type !== 'user' && (
                <div>
                  <Button onPress={() => release.mutate()} isDisabled={busy}>
                    {t('tasks.release')}
                  </Button>
                </div>
              )}
              {task.canDelegate && (
                <div>
                  <Button onPress={() => setDelegating(true)} isDisabled={busy} data-testid="delegate">
                    {t('tasks.delegate')}
                  </Button>
                </div>
              )}
              {task.canComplete && (
                <form
                  onSubmit={submit}
                  className="flex flex-col gap-3"
                  aria-label={t('tasks.decision')}
                >
                  <TextAreaField
                    label={t('tasks.commentLabel')}
                    value={comment}
                    onChange={(v) => {
                      setComment(v);
                      if (v.trim()) setNeeds(null);
                    }}
                    maxLength={2000}
                    isInvalid={!!needs}
                    errorMessage={
                      needs ? t('tasks.commentRequired', { outcome: needLabel }) : undefined
                    }
                    description={
                      required.length
                        ? t('tasks.commentRequiredHint', { outcomes: required.join(', ') })
                        : undefined
                    }
                  />
                  <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label={t('tasks.outcomes')}
                  >
                    {task.outcomes.map((o, i) => (
                      <Button
                        key={o.key}
                        variant={i === 0 ? 'primary' : 'secondary'}
                        onPress={() => decide(o.key)}
                        isDisabled={busy}
                        data-testid={`outcome-${o.key}`}
                      >
                        {o.label}
                      </Button>
                    ))}
                  </div>
                </form>
              )}
            </section>
          )}

          <section aria-labelledby="task-comments" className="flex flex-col gap-2">
            <h2 id="task-comments" className="m-0 label-mono text-muted">
              {t('tasks.comments')}
            </h2>
            {task.comments.length === 0 ? (
              <p className="m-0 text-sm text-muted">{t('tasks.commentsEmpty')}</p>
            ) : (
              <ul
                className="m-0 p-0 list-none flex flex-col gap-2"
                aria-label={t('tasks.comments')}
              >
                {task.comments.map((c) => (
                  <li key={c.id} className="text-sm" data-testid="task-comment">
                    <p className="m-0 text-ink">{c.body}</p>
                    <p className="m-0 text-xs text-muted">
                      <bdi>{c.author.displayName}</bdi> ·{' '}
                      <time dateTime={c.createdAt}>{date.format(new Date(c.createdAt))}</time>
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {open && (
              <div>
                <Button
                  onPress={() => comment.trim() && addComment.mutate(comment.trim())}
                  isDisabled={!comment.trim() || addComment.isPending}
                >
                  {t('tasks.addComment')}
                </Button>
              </div>
            )}
          </section>

          <section aria-labelledby="task-history" className="flex flex-col gap-1">
            <h2 id="task-history" className="m-0 label-mono text-muted">
              {t('tasks.history')}
            </h2>
            <HistoryList events={task.history} label={t('tasks.history')} />
          </section>
        </aside>
      </div>
      {delegating && (
        <DelegateDialog
          task={task}
          onClose={() => setDelegating(false)}
          onDone={() => {
            refresh();
            void navigate('/tasks');
          }}
        />
      )}
    </div>
  );
}
