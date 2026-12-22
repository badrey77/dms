import {
  cancelWorkflow,
  getListDocumentWorkflowsQueryKey,
  listDocumentWorkflows,
  type Document,
  type WorkflowInstanceOutput,
} from '@dms/api-client';
import { AlertDialog, Banner, Button, Icon, Link, Spinner, StatusPill, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument } from '../documents/queries';
import { invalidateTasks, invalidateWorkflowsOf, taskHref } from '../tasks/queries';
import { HistoryList } from './History';
import { StartWorkflowDialog } from './StartWorkflowDialog';
import { intlLocale } from '../../app/i18n';

export function useDocumentWorkflows(documentId: string) {
  return useQuery({
    queryKey: getListDocumentWorkflowsQueryKey(documentId),
    queryFn: ({ signal }) => listDocumentWorkflows(documentId, undefined, signal),
    refetchInterval: 30_000,
  });
}

export const canStartWorkflow = (
  doc: Document,
  runs: readonly WorkflowInstanceOutput[] | undefined,
) =>
  doc.rights.includes('startWorkflow') &&
  (doc.status === 'filed' || doc.status === 'active') &&
  !(runs ?? []).some((r) => r.status === 'running');

function RunStatus({ run }: { run: WorkflowInstanceOutput }) {
  const { t } = useTranslation();
  if (run.status === 'running')
    return (
      <StatusPill tone="primary" icon="activity" className="normal-case">
        {t('workflow.status.running')}
      </StatusPill>
    );
  if (run.status === 'cancelled')
    return (
      <StatusPill icon="close" className="normal-case">
        {t('workflow.status.cancelled')}
      </StatusPill>
    );
  return run.result === 'rejected' ? (
    <StatusPill tone="danger" icon="alert" className="normal-case">
      {t('workflow.status.rejected')}
    </StatusPill>
  ) : (
    <StatusPill tone="success" icon="check" className="normal-case">
      {t('workflow.status.approved')}
    </StatusPill>
  );
}

/**
 * Workflow tab S19 (T12.42): every run on the document, newest first, with its status, the open task of the current step, the step history
 * with who decided what and the comments, **Start workflow** (S18) when the caller may and no run is in progress, and **Cancel** on a run
 * that is still going (`canCancel`).
 */
export function WorkflowTab({ doc }: { doc: Document }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const runs = useDocumentWorkflows(doc.id);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState<WorkflowInstanceOutput | null>(null);
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });

  const cancel = useMutation({
    mutationFn: (run: WorkflowInstanceOutput) => cancelWorkflow(run.id, {}),
    onSuccess: () => toast({ tone: 'success', title: t('workflow.cancelled') }),
    onError: (e) =>
      toast({
        tone: 'danger',
        title: t('workflow.cancelFailed'),
        description: problemMessage(e, t),
      }),
    onSettled: () => {
      void invalidateWorkflowsOf(qc, doc.id);
      void invalidateDocument(qc, doc.id);
      void invalidateTasks(qc);
    },
  });

  if (runs.isPending) return <Spinner label={t('app.loading')} />;
  if (runs.error) return <Banner tone="danger">{problemMessage(runs.error, t)}</Banner>;
  const items = runs.data.items;

  return (
    <div className="flex flex-col gap-3 py-2" data-testid="workflow-tab">
      {canStartWorkflow(doc, items) && (
        <div>
          <Button variant="primary" onPress={() => setStarting(true)}>
            <Icon name="activity" />
            {t('workflow.start')}
          </Button>
        </div>
      )}
      {items.length === 0 ? (
        <p className="m-0 text-muted">{t('workflow.empty')}</p>
      ) : (
        items.map((run) => {
          const open = run.tasks.filter((x) => x.status === 'open');
          return (
            <section
              key={run.id}
              aria-label={t('workflow.runLabel', { name: run.defName, n: run.runNo })}
              className="flex flex-col gap-2 border border-subtle rounded-card p-3"
              data-testid="workflow-run"
            >
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 text-base font-semibold text-ink">
                  <bdi>{run.defName}</bdi>{' '}
                  <span className="text-muted font-normal">
                    · {t('tasks.run', { n: run.runNo })}
                  </span>
                </h2>
                <RunStatus run={run} />
              </div>
              <p className="m-0 text-sm text-fg">
                {t('workflow.startedBy', {
                  name: run.startedBy?.displayName ?? t('activity.system'),
                  time: date.format(new Date(run.startedAt)),
                })}
                {run.endedAt &&
                  ` · ${t('workflow.endedAt', { time: date.format(new Date(run.endedAt)) })}`}
              </p>
              {run.status === 'running' && run.currentStep && (
                <p className="m-0 text-sm text-ink">
                  {t('workflow.currentStep', { step: run.currentStep.name })}
                  {open.map((x) => (
                    <span key={x.id}>
                      {' · '}
                      <Link href={taskHref(x.id)}>
                        <bdi>{x.title}</bdi>
                      </Link>
                    </span>
                  ))}
                </p>
              )}
              <HistoryList
                events={run.history}
                label={t('workflow.historyLabel', { n: run.runNo })}
              />
              {run.canCancel && (
                <div>
                  <Button onPress={() => setCancelling(run)}>{t('workflow.cancel')}</Button>
                </div>
              )}
            </section>
          );
        })
      )}
      {starting && <StartWorkflowDialog document={doc} onClose={() => setStarting(false)} />}
      {cancelling && (
        <AlertDialog
          isOpen
          destructive
          title={t('workflow.cancelTitle', { name: cancelling.defName })}
          confirmLabel={t('workflow.cancelConfirm')}
          cancelLabel={t('items.cancel')}
          onOpenChange={(open) => !open && setCancelling(null)}
          onConfirm={() => cancel.mutate(cancelling)}
        >
          {t('workflow.cancelBody')}
        </AlertDialog>
      )}
    </div>
  );
}
