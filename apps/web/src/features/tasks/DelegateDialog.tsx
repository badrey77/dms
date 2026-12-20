import { delegateTask, isApiError, type Principal, type TaskOutput } from '@dms/api-client';
import { Banner, Button, Dialog, TextAreaField, useToast } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { PrincipalSearch } from '../permissions/PrincipalSearch';
import { invalidateTasks, isTaskClaimed, isTaskClosed } from './queries';

/**
 * Delegate… (T13.41): pick one user (the principal picker, users only) and an optional comment. The task becomes theirs and leaves your lists.
 * 422 DELEGATE_NOT_ELIGIBLE (disabled, or already the assignee) and 400 (unknown user) are explained in the dialog; 409 TASK_CLAIMED and
 * TASK_CLOSED close it with a message and a refresh.
 */
export function DelegateDialog({
  task,
  onClose,
  onDone,
}: {
  task: Pick<TaskOutput, 'id' | 'title'>;
  onClose: () => void;
  onDone?: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [target, setTarget] = useState<Principal | null>(null);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: () =>
      delegateTask(task.id, { toUserId: target!.id!, ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    onSuccess: (d) => {
      toast({
        tone: 'success',
        title: t('tasks.delegated', { title: task.title, name: d.assignee.displayName ?? target?.displayName ?? '' }),
      });
      void invalidateTasks(qc);
      onDone?.();
      onClose();
    },
    onError: (e) => {
      if (isApiError(e) && e.status === 422 && e.code === 'DELEGATE_NOT_ELIGIBLE') {
        setError(t('tasks.delegateNotEligible', { name: target?.displayName ?? '' }));
      } else if (isApiError(e) && e.status === 400) {
        setError(t('tasks.delegateInvalid'));
      } else {
        toast({
          tone: 'danger',
          title: isTaskClaimed(e)
            ? t('tasks.conflictClaimedTitle')
            : isTaskClosed(e)
              ? t('tasks.closedTitle')
              : t('tasks.delegateFailed', { title: task.title }),
          description: problemMessage(e, t),
        });
        void invalidateTasks(qc);
        if (isTaskClaimed(e) || isTaskClosed(e)) onClose();
      }
    },
  });

  return (
    <Dialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={t('tasks.delegateTitle', { title: task.title })}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={send.isPending}>
            {t('items.cancel')}
          </Button>
          <Button variant="primary" onPress={() => send.mutate()} isDisabled={!target?.id || send.isPending}>
            {t('tasks.delegateConfirm')}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3" data-testid="delegate-dialog">
        <p className="m-0 text-sm">{t('tasks.delegateIntro')}</p>
        {error && (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        )}
        <PrincipalSearch
          label={t('tasks.delegateTo')}
          placeholder={t('tasks.delegatePlaceholder')}
          exclude={new Set()}
          filter={(p) => p.type === 'user'}
          value={target}
          onChange={(p) => {
            setTarget(p);
            setError(null);
          }}
        />
        <TextAreaField
          label={t('tasks.delegateComment')}
          value={comment}
          onChange={setComment}
          maxLength={2000}
        />
      </div>
    </Dialog>
  );
}
