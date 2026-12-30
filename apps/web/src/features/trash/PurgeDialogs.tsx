import { ApiError, emptyTrash, getOperation, purgeDocument, trashQueryKey, type Operation, type TrashedDocument } from '@dms/api-client';
import { Banner, Button, Dialog, TextField, useToast } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';

/** What the server wants typed to empty the trash, in every language. */
export const EMPTY_TRASH_WORDS = 'EMPTY TRASH';
const POLL_MS = 600;
const isFinal = (op: Operation) => op.status === 'done' || op.status === 'partial' || op.status === 'failed';

const purgeMessage = (e: unknown, t: TFunction): string => {
  const code = e instanceof ApiError ? (e.status === 403 ? 'FORBIDDEN' : e.code) : '';
  return t(`trash.purgeErrors.${code}`, { defaultValue: problemMessage(e, t) });
};

/** A dialog that only lets its destructive button act once `expected` has been typed. */
function TypedConfirmation(props: {
  title: string;
  warning: string;
  label: string;
  expected: string;
  action: string;
  error: string | null;
  isPending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const matches = typed === props.expected;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (matches && !props.isPending) props.onConfirm();
  };
  return (
    <Dialog title={props.title} isOpen onOpenChange={(open) => !open && props.onClose()}>
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <Banner tone="warning">{props.warning}</Banner>
        <p className="m-0">{t('trash.purgeRefused')}</p>
        <TextField label={props.label} value={typed} onChange={setTyped} autoComplete="off" />
        {props.error && (
          <p role="alert" className="m-0 text-sm text-danger">
            {props.error}
          </p>
        )}
        <div className="flex justify-end gap-2 mt-3">
          <Button onPress={props.onClose}>{t('trash.cancel')}</Button>
          <Button type="submit" variant="danger" isDisabled={!matches || props.isPending}>
            {props.action}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function PurgeDocumentDialog({ doc, onClose }: { doc: TrashedDocument; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [error, setError] = useState<string | null>(null);
  const purge = useMutation({
    mutationFn: () => purgeDocument(doc.id, { confirmName: doc.name }),
    onSuccess: async () => {
      onClose();
      toast({ tone: 'success', title: t('trash.purged', { name: doc.name }) });
      qc.removeQueries({ predicate: (query) => query.queryKey.some((k) => typeof k === 'string' && k.includes(doc.id)) });
      await Promise.all([qc.invalidateQueries({ queryKey: trashQueryKey }), invalidateFolder(qc, doc.folderId)]);
    },
    onError: (e) => setError(purgeMessage(e, t)),
  });
  return (
    <TypedConfirmation
      title={t('trash.purgeTitle', { name: doc.name })}
      warning={t('trash.purgeWarning')}
      label={t('trash.typeName', { name: doc.name })}
      expected={doc.name}
      action={t('trash.purge')}
      error={error}
      isPending={purge.isPending}
      onConfirm={() => {
        setError(null);
        purge.mutate();
      }}
      onClose={onClose}
    />
  );
}

/** Starts the operation, then follows it and says how many documents went and how many stayed. */
export function EmptyTrashDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast, dismiss } = useToast();
  const [error, setError] = useState<string | null>(null);

  // Not tied to the dialog: it closes as soon as the server has accepted the operation.
  const follow = async (id: string) => {
    const toastId = toast({ tone: 'info', title: t('trash.emptying'), timeout: null });
    try {
      let op = await getOperation(id);
      while (!isFinal(op)) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        op = await getOperation(id);
      }
      dismiss(toastId);
      await Promise.all([qc.invalidateQueries({ queryKey: trashQueryKey }), ...op.items.map((i) => invalidateDocument(qc, i.documentId))]);
      const { done, failed, total } = op.counts;
      if (failed === 0) toast({ tone: 'success', title: t('trash.emptied', { count: done }) });
      else {
        const reasons = [...new Set(op.items.filter((i) => i.status === 'failed').map((i) => t(`trash.purgeErrors.${i.errorCode}`, { defaultValue: i.message ?? i.errorCode ?? '' })))];
        toast({ tone: failed === total ? 'danger' : 'warning', title: t('trash.emptiedPartly', { done, failed }), description: reasons.join(' '), timeout: null });
      }
    } catch (e) {
      dismiss(toastId);
      toast({ tone: 'danger', title: t('trash.emptyFailed'), description: purgeMessage(e, t) });
    }
  };
  const start = useMutation({
    mutationFn: () => emptyTrash({ confirm: EMPTY_TRASH_WORDS, olderThanDays: 0 }),
    onSuccess: (accepted) => {
      onClose();
      void follow(accepted.id);
    },
    onError: (e) => setError(purgeMessage(e, t)),
  });
  return (
    <TypedConfirmation
      title={t('trash.emptyConfirmTitle')}
      warning={t('trash.emptyWarning')}
      label={t('trash.typeWords', { words: EMPTY_TRASH_WORDS })}
      expected={EMPTY_TRASH_WORDS}
      action={t('trash.emptyAction')}
      error={error}
      isPending={start.isPending}
      onConfirm={() => {
        setError(null);
        start.mutate();
      }}
      onClose={onClose}
    />
  );
}
