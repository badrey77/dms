import { createOperation, getOperation, type CreateOperationType, type Operation } from '@dms/api-client';
import { Button, Dialog, StatusPill, useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';
import type { OpItem } from './operations';

const POLL_MS = 600;
const isFinal = (op: Operation) => op.status === 'done' || op.status === 'partial' || op.status === 'failed';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Finished {
  op: Operation;
  names: Map<string, string>;
  target?: string;
}

/** Per-item results of a finished bulk operation: every document with its outcome, failures with the reason. */
export function OperationResultDialog({ result, onClose }: { result: Finished; onClose: () => void }) {
  const { t } = useTranslation();
  const { op, names } = result;
  const failed = op.items.filter((i) => i.status === 'failed');
  return (
    <Dialog
      isOpen
      size="lg"
      title={t(`bulk.resultTitle.${op.type}`)}
      onOpenChange={(open) => !open && onClose()}
      actions={(close) => (
        <Button variant="primary" onPress={close}>
          {t('bulk.close')}
        </Button>
      )}
    >
      <p className="m-0 mb-3" role="status">
        {t('bulk.resultSummary', { done: op.counts.done, failed: op.counts.failed, total: op.counts.total })}
      </p>
      <table className="w-full text-sm border-collapse" data-testid="operation-results">
        <caption className="sr-only">{t(`bulk.resultTitle.${op.type}`)}</caption>
        <thead>
          <tr className="text-start text-muted">
            <th scope="col" className="py-1 pe-3 font-medium">
              {t('bulk.document')}
            </th>
            <th scope="col" className="py-1 pe-3 font-medium">
              {t('bulk.outcome')}
            </th>
            <th scope="col" className="py-1 font-medium">
              {t('bulk.reason')}
            </th>
          </tr>
        </thead>
        <tbody>
          {[...failed, ...op.items.filter((i) => i.status !== 'failed')].map((i) => (
            <tr key={i.documentId} data-status={i.status} className="border-t border-subtle align-top">
              <th scope="row" className="py-1 pe-3 text-start font-medium text-ink">
                {names.get(i.documentId) ?? i.documentId}
              </th>
              <td className="py-1 pe-3">
                <StatusPill tone={i.status === 'failed' ? 'danger' : i.status === 'done' ? 'success' : 'neutral'}>{t(`bulk.item.${i.status}`)}</StatusPill>
              </td>
              <td className="py-1 text-fg">{i.status === 'failed' ? t(`bulk.reasons.${i.errorCode}`, { defaultValue: i.message ?? i.errorCode ?? t('problems.UNKNOWN') }) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}

/**
 * Bulk move and trash (T6.43): `POST /operations`, then one progress toast that polls `GET /operations/{id}` until the
 * operation ends; the lists refresh, a summary toast follows and, when some documents failed, a dialog lists every
 * document with its outcome and the reason for each failure. The progress is also announced to screen readers.
 */
export function useBulkOperations() {
  const { t } = useTranslation();
  const { toast, update, dismiss } = useToast();
  const qc = useQueryClient();
  const [finished, setFinished] = useState<Finished | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(
    async (type: CreateOperationType, items: OpItem[], fromFolderId: string, target?: { id: string; name: string }) => {
      const names = new Map(items.map((i) => [i.id, i.name]));
      const total = items.length;
      const title = type === 'move' ? t('bulk.moving', { count: total, target: target?.name }) : t('bulk.trashing', { count: total });
      const toastId = toast({ tone: 'info', title, timeout: null, progress: { value: 0, max: total, label: t('bulk.progress') } });
      try {
        const accepted = await createOperation({ type, documentIds: items.map((i) => i.id), ...(type === 'move' && target ? { targetFolderId: target.id } : {}) });
        let op = await getOperation(accepted.id);
        while (!isFinal(op) && alive.current) {
          update(toastId, { progress: { value: op.counts.done + op.counts.failed, max: op.counts.total, label: t('bulk.progress') } });
          await sleep(POLL_MS);
          op = await getOperation(accepted.id);
        }
        dismiss(toastId);
        await Promise.all([
          invalidateFolder(qc, fromFolderId),
          target ? invalidateFolder(qc, target.id) : undefined,
          qc.invalidateQueries({ queryKey: ['/api/v1/documents'] }),
          ...op.items.filter((i) => i.status === 'done').map((i) => invalidateDocument(qc, i.documentId)),
        ]);
        const { done, failed } = op.counts;
        if (failed === 0) {
          toast({ tone: 'success', title: type === 'move' ? t('bulk.movedAll', { count: done, target: target?.name }) : t('bulk.trashedAll', { count: done }) });
        } else {
          toast({ tone: failed === total ? 'danger' : 'warning', title: t('bulk.partial', { done, total, failed }) });
          setFinished({ op, names, target: target?.name });
        }
      } catch (e) {
        dismiss(toastId);
        toast({ tone: 'danger', title: t('bulk.failed'), description: problemMessage(e, t) });
      }
    },
    [t, toast, update, dismiss, qc],
  );

  const dialog: ReactNode = finished ? <OperationResultDialog result={finished} onClose={() => setFinished(null)} /> : null;
  return { run, dialog };
}
