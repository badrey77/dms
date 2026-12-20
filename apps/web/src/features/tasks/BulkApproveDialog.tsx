import { bulkCompleteTasks, type BulkCompleteTasksResponseOutput } from '@dms/api-client';
import { Banner, Button, Dialog, Icon, TextAreaField } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateTasks } from './queries';

/**
 * Approve selected (T13.41): one optional comment for all the tasks. The answer is always 200 with one result per task, so the dialog stays open
 * and lists what was approved and what failed with the reason (a task claimed by someone else, already closed, a comment required...).
 */
export function BulkApproveDialog({
  tasks: selection,
  onClose,
  onDone,
}: {
  tasks: Array<{ id: string; title: string }>;
  onClose: () => void;
  /** Called once the results are shown (clears the selection). */
  onDone: () => void;
}) {
  const { t } = useTranslation();
  // A snapshot: the selection is cleared once the tasks are done, but the results still name them.
  const [tasks] = useState(selection);
  const qc = useQueryClient();
  const [comment, setComment] = useState('');
  const [result, setResult] = useState<BulkCompleteTasksResponseOutput | null>(null);
  const titleOf = (id: string) => tasks.find((x) => x.id === id)?.title ?? id;

  const send = useMutation({
    mutationFn: () =>
      bulkCompleteTasks({
        taskIds: tasks.map((x) => x.id),
        outcome: 'approve',
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      }),
    onSuccess: (d) => {
      setResult(d);
      onDone();
      void invalidateTasks(qc);
    },
  });
  const failed = result?.results.filter((r) => r.status === 'failed') ?? [];
  const done = result?.results.filter((r) => r.status === 'completed') ?? [];

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={t('tasks.bulk.title', { count: tasks.length })}
      actions={(close) =>
        result ? (
          <Button variant="primary" onPress={close}>
            {t('tasks.bulk.close')}
          </Button>
        ) : (
          <>
            <Button onPress={close} isDisabled={send.isPending}>
              {t('items.cancel')}
            </Button>
            <Button variant="primary" onPress={() => send.mutate()} isDisabled={send.isPending}>
              {t('tasks.bulk.confirm', { count: tasks.length })}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-3" data-testid="bulk-dialog">
        {!result ? (
          <>
            <p className="m-0 text-sm">{t('tasks.bulk.intro', { count: tasks.length })}</p>
            {send.error && (
              <Banner tone="danger" role="alert">
                {problemMessage(send.error, t)}
              </Banner>
            )}
            <TextAreaField
              label={t('tasks.bulk.comment')}
              value={comment}
              onChange={setComment}
              maxLength={2000}
            />
          </>
        ) : (
          <div role="status" className="flex flex-col gap-3" data-testid="bulk-results">
            <p className="m-0 text-sm font-semibold text-ink">
              {t('tasks.bulk.summary', { completed: result.completed, failed: result.failed })}
            </p>
            {done.length > 0 && (
              <ul className="m-0 p-0 list-none flex flex-col gap-1" aria-label={t('tasks.bulk.approved')}>
                {done.map((r) => (
                  <li key={r.taskId} className="flex items-center gap-2 text-sm" data-testid="bulk-ok">
                    <Icon name="check" size={14} aria-hidden />
                    <span>{t('tasks.bulk.itemApproved', { title: titleOf(r.taskId) })}</span>
                  </li>
                ))}
              </ul>
            )}
            {failed.length > 0 && (
              <ul className="m-0 p-0 list-none flex flex-col gap-1" aria-label={t('tasks.bulk.failedList')}>
                {failed.map((r) => (
                  <li key={r.taskId} className="flex items-start gap-2 text-sm text-danger" data-testid="bulk-failed">
                    <Icon name="alert" size={14} className="mt-1 shrink-0" aria-hidden />
                    <span>
                      {t('tasks.bulk.itemFailed', {
                        title: titleOf(r.taskId),
                        reason: t(`tasks.bulk.code.${r.code ?? 'UNKNOWN'}`, { defaultValue: r.message ?? t('problems.UNKNOWN') }),
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
