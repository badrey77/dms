import { createIngest, isIngestFinal, newIdempotencyKey, uploadFile } from '@dms/api-client';
import { Button, Dialog, Icon, IconButton, Progress } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { FileTrigger } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { ingestErrorMessage, problemMessage } from '../../lib/problems';
import { invalidateFolder, useIngestJob } from '../documents/queries';

/** Phase 1 allowlist (T1.24): PDF, TIFF, JPEG, PNG. The scan stage sniffs the real type. */
export const ACCEPTED_TYPES = ['application/pdf', 'image/tiff', 'image/jpeg', 'image/png', '.pdf', '.tif', '.tiff', '.jpg', '.jpeg', '.png'];

interface Entry {
  key: string;
  file: File;
  idempotencyKey: string;
  state: 'queued' | 'uploading' | 'submitted' | 'failed';
  loaded: number;
  jobId?: string;
  error?: string;
}

type Outcome = 'pending' | 'done' | 'failed';

function formatSize(bytes: number, locale: string) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: i === 0 ? 0 : 1 }).format(v)} ${units[i]}`;
}

/** One file: byte progress, then the ingest job's stage until it is active or failed (with the reason). */
function FileRow({ entry, folderId, onOutcome }: { entry: Entry; folderId: string; onOutcome: (key: string, o: Outcome) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const job = useIngestJob(entry.jobId);
  const data = job.data;

  // The grid shows the new row as soon as `register` created the document, and refreshes when the job ends.
  const registered = !!data?.documentId;
  const final = data ? isIngestFinal(data) : false;
  useEffect(() => {
    if (registered || final) void invalidateFolder(qc, folderId);
  }, [registered, final, qc, folderId]);

  let outcome: Outcome = 'pending';
  let value: number | undefined;
  let valueLabel: string;
  let tone: 'primary' | 'pipeline' | 'success' | 'danger' = 'primary';
  if (entry.state === 'failed') {
    outcome = 'failed';
    value = 100;
    tone = 'danger';
    valueLabel = t('upload.failed', { reason: entry.error });
  } else if (entry.state === 'queued') {
    value = 0;
    valueLabel = t('upload.waiting');
  } else if (entry.state === 'uploading') {
    value = entry.file.size ? Math.round((entry.loaded / entry.file.size) * 100) : 0;
    valueLabel = t('upload.uploading', { percent: value });
  } else if (!data) {
    valueLabel = t('upload.submitted');
    tone = 'pipeline';
  } else if (data.status === 'completed') {
    outcome = 'done';
    value = 100;
    tone = 'success';
    valueLabel = t('upload.done');
  } else if (data.status === 'failed' || data.status === 'cancelled') {
    outcome = 'failed';
    value = 100;
    tone = 'danger';
    valueLabel = t('upload.failed', { reason: ingestErrorMessage(data.errors.at(-1), t) });
  } else {
    tone = 'pipeline';
    valueLabel = data.stage ? t('upload.processingStage', { stage: t(`stage.${data.stage}`, { defaultValue: data.stage }) }) : t('upload.queuedForProcessing');
  }

  useEffect(() => onOutcome(entry.key, outcome), [entry.key, outcome, onOutcome]);

  return (
    <li className="flex items-center gap-3 py-2 border-b border-subtle last:border-b-0" data-testid="upload-row">
      <Icon
        name={outcome === 'failed' ? 'alert' : outcome === 'done' ? 'check' : 'document'}
        className={outcome === 'failed' ? 'text-danger' : outcome === 'done' ? 'text-success' : 'text-muted'}
      />
      <Progress label={entry.file.name} value={value} valueLabel={valueLabel} tone={tone} />
    </li>
  );
}

export interface UploadDialogProps {
  folderId: string;
  folderName: string;
  onClose: () => void;
}

/**
 * Basic upload dialog (T1.42, D-27): pick several files for the current folder, then for each one
 * `POST /uploads` → PUT to the presigned URL → complete → `POST /ingest` (Idempotency-Key), and poll the job
 * until the document is active or the job failed (reason shown). The full Uppy drawer comes in Phase 8.
 */
export function UploadDialog({ folderId, folderName, onClose }: UploadDialogProps) {
  const { t, i18n } = useTranslation();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [started, setStarted] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const abort = useRef<AbortController | null>(null);
  const seq = useRef(0);

  useEffect(() => () => abort.current?.abort(), []);

  const update = (key: string, patch: Partial<Entry>) => setEntries((all) => all.map((e) => (e.key === key ? { ...e, ...patch } : e)));

  const addFiles = (files: FileList | null) => {
    if (!files) return;
    const added = [...files].map((file) => ({
      key: `f${++seq.current}`,
      file,
      idempotencyKey: newIdempotencyKey(),
      state: 'queued' as const,
      loaded: 0,
    }));
    setEntries((all) => [...all, ...added]);
  };

  const start = async () => {
    setStarted(true);
    const controller = new AbortController();
    abort.current = controller;
    for (const entry of entries) {
      if (controller.signal.aborted) return;
      update(entry.key, { state: 'uploading' });
      try {
        const uploadId = await uploadFile(entry.file, (p) => update(entry.key, { loaded: p.loaded }), controller.signal);
        const job = await createIngest({ uploadIds: [uploadId], targetFolderId: folderId }, entry.idempotencyKey, controller.signal);
        update(entry.key, { state: 'submitted', jobId: job.id, loaded: entry.file.size });
      } catch (e) {
        if (controller.signal.aborted) return;
        update(entry.key, { state: 'failed', error: problemMessage(e, t) });
      }
    }
  };

  const onOutcome = useRef((key: string, o: Outcome) => setOutcomes((prev) => (prev[key] === o ? prev : { ...prev, [key]: o }))).current;

  const done = entries.filter((e) => outcomes[e.key] === 'done').length;
  const failed = entries.filter((e) => outcomes[e.key] === 'failed').length;
  const allSettled = started && entries.length > 0 && done + failed === entries.length;
  // Closing aborts byte transfers still running; jobs already submitted keep running on the server.
  const transferring = started && entries.some((e) => e.state === 'queued' || e.state === 'uploading');

  return (
    <Dialog title={t('upload.title', { folder: folderName })} isOpen onOpenChange={(open) => !open && onClose()} isDismissable={!started || allSettled}>
      <div className="flex flex-col gap-4">
        {!started && (
          <div className="flex flex-col items-start gap-2 p-4 border-2 border-dashed border-control rounded-card">
            <p className="m-0 text-fg">{t('upload.hint')}</p>
            <FileTrigger allowsMultiple acceptedFileTypes={ACCEPTED_TYPES} onSelect={addFiles}>
              <Button>
                <Icon name="plus" />
                {t('upload.chooseFiles')}
              </Button>
            </FileTrigger>
          </div>
        )}

        {entries.length > 0 &&
          (started ? (
            <>
              <p className="m-0 text-fg" role="status">
                {allSettled ? t('upload.summaryDone', { done, failed }) : t('upload.summaryRunning', { done: done + failed, total: entries.length })}
              </p>
              <ul className="m-0 p-0 list-none max-h-80 overflow-auto" aria-label={t('upload.files')}>
                {entries.map((entry) => (
                  <FileRow key={entry.key} entry={entry} folderId={folderId} onOutcome={onOutcome} />
                ))}
              </ul>
            </>
          ) : (
            <ul className="m-0 p-0 list-none max-h-80 overflow-auto" aria-label={t('upload.selectedFiles')}>
              {entries.map((entry) => (
                <li key={entry.key} className="flex items-center gap-3 py-1.5 border-b border-subtle last:border-b-0">
                  <Icon name="document" className="text-muted shrink-0" />
                  <span className="flex-1 min-w-0 truncate text-ink">{entry.file.name}</span>
                  <span className="text-muted text-xs whitespace-nowrap">{formatSize(entry.file.size, i18n.language)}</span>
                  <IconButton
                    aria-label={t('upload.remove', { name: entry.file.name })}
                    onPress={() => setEntries((all) => all.filter((e) => e.key !== entry.key))}
                  >
                    <Icon name="close" />
                  </IconButton>
                </li>
              ))}
            </ul>
          ))}

        <div className="flex justify-end gap-2">
          {!started ? (
            <>
              <Button onPress={onClose}>{t('items.cancel')}</Button>
              <Button variant="primary" isDisabled={entries.length === 0} onPress={() => void start()}>
                <Icon name="upload" />
                {t('upload.start', { count: entries.length })}
              </Button>
            </>
          ) : (
            <Button variant={allSettled ? 'primary' : 'secondary'} onPress={onClose}>
              {transferring ? t('upload.stopAndClose') : t('upload.close')}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
