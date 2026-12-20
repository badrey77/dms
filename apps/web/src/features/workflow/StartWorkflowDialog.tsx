import { listWorkflowDefs, startDocumentWorkflow, type Document } from '@dms/api-client';
import { Banner, Button, Dialog, Option, Select, Spinner, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument } from '../documents/queries';
import { invalidateTasks, invalidateWorkflowsOf, isWorkflowRunning } from '../tasks/queries';

/**
 * Start workflow S18 (T12.42): pick one of the enabled definitions and start it on the document (`startWorkflow` right). A run already in
 * progress (409 WORKFLOW_RUNNING) and a document that is not filed (422 WORKFLOW_NOT_STARTABLE) are explained in the dialog.
 */
export function StartWorkflowDialog({
  document: doc,
  onClose,
  onStarted,
}: {
  document: Document;
  onClose: () => void;
  onStarted?: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const defs = useQuery({
    queryKey: ['workflow-defs', 'enabled'],
    queryFn: ({ signal }) => listWorkflowDefs({ enabled: 'true' }, undefined, signal),
  });
  const items = (defs.data?.items ?? []).filter((d) => d.enabled);
  const [picked, setPicked] = useState<string | null>(null);
  const key = picked ?? items[0]?.key ?? null;

  const start = useMutation({
    mutationFn: () => startDocumentWorkflow(doc.id, { definitionKey: key! }),
    onSuccess: (run) => {
      toast({ tone: 'success', title: t('workflow.started', { name: run.defName }) });
      void invalidateWorkflowsOf(qc, doc.id);
      void invalidateDocument(qc, doc.id);
      void invalidateTasks(qc);
      onStarted?.();
      onClose();
    },
    onError: () => {
      void invalidateWorkflowsOf(qc, doc.id);
      void invalidateDocument(qc, doc.id);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (key) start.mutate();
  };

  return (
    <Dialog
      title={t('workflow.startTitle', { name: doc.name })}
      isOpen
      onOpenChange={(open) => !open && onClose()}
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        {start.error && (
          <Banner
            tone={isWorkflowRunning(start.error) ? 'warning' : 'danger'}
            role="alert"
            title={
              isWorkflowRunning(start.error)
                ? t('workflow.runningTitle')
                : t('workflow.startFailed')
            }
          >
            {isWorkflowRunning(start.error)
              ? t('workflow.runningBody')
              : problemMessage(start.error, t)}
          </Banner>
        )}
        {defs.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : items.length === 0 ? (
          <p className="m-0 text-fg">{t('workflow.noneEnabled')}</p>
        ) : (
          <>
            <Select
              label={t('workflow.pick')}
              selectedKey={key}
              onSelectionChange={(k) => setPicked(String(k))}
              items={items.map((d) => ({ id: d.key, label: d.name, description: d.description }))}
            >
              {(o) => <Option id={o.id}>{o.label}</Option>}
            </Select>
            {items.find((d) => d.key === key)?.description && (
              <p className="m-0 text-sm text-fg">{items.find((d) => d.key === key)?.description}</p>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isDisabled={!key || start.isPending}>
            {t('workflow.start')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
