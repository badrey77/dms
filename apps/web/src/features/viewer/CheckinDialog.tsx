import { checkinDocument, newIdempotencyKey, uploadFile, type Document } from '@dms/api-client';
import { Banner, Button, Dialog, Icon, IconButton, Progress, TextAreaField, useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileTrigger } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { ingestErrorMessage, isVersionConflict, problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder, useIngestJob } from '../documents/queries';
import { ACCEPTED_TYPES } from '../upload/UploadDialog';

type Step = { kind: 'form' } | { kind: 'uploading'; loaded: number } | { kind: 'processing'; jobId: string } | { kind: 'failed'; message: string };

export interface CheckinDialogProps {
  document: Document;
  etag: string | null;
  onClose: () => void;
  /** Called with the new version number once the new version is active (or with null for an unlock-only check-in). */
  onDone: (versionNo: number | null) => void;
}

/**
 * Check-in (T1.45): optional new file + comment. With a file: upload → `POST /documents/{id}/checkin`
 * (If-Match, Idempotency-Key) → 202 → poll the `new_version` job ("Processing new version…") → v+1.
 * Without a file the lock is released. Failures show the reason.
 */
export function CheckinDialog({ document: doc, etag, onClose, onDone }: CheckinDialogProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [comment, setComment] = useState('');
  const [step, setStep] = useState<Step>({ kind: 'form' });
  const idempotencyKey = useRef(newIdempotencyKey());
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const job = useIngestJob(step.kind === 'processing' ? step.jobId : null);
  const jobStatus = job.data?.status;
  useEffect(() => {
    if (!job.data) return;
    if (jobStatus === 'completed') {
      void Promise.all([invalidateDocument(qc, doc.id), invalidateFolder(qc, doc.folderId)]).then(() => {
        toast({ tone: 'success', title: t('checkin.done', { n: job.data?.versionNo ?? '' }) });
        onDone(job.data?.versionNo ?? null);
      });
    } else if (jobStatus === 'failed' || jobStatus === 'cancelled') {
      void invalidateDocument(qc, doc.id);
      idempotencyKey.current = newIdempotencyKey(); // a retry is a new request (likely a new upload)
      setStep({ kind: 'failed', message: t('checkin.failed', { reason: ingestErrorMessage(job.data.errors.at(-1), t) }) });
    }
  }, [jobStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const controller = new AbortController();
    abort.current = controller;
    const headers: Record<string, string> = { 'Idempotency-Key': idempotencyKey.current };
    if (etag) headers['If-Match'] = etag;
    try {
      if (!file) {
        await checkinDocument(doc.id, comment ? { comment } : {}, { headers });
        await invalidateDocument(qc, doc.id);
        toast({ tone: 'success', title: t('checkin.unlocked') });
        onDone(null);
        return;
      }
      setStep({ kind: 'uploading', loaded: 0 });
      const uploadId = await uploadFile(file, (p) => setStep({ kind: 'uploading', loaded: p.loaded }), controller.signal);
      const accepted = await checkinDocument(doc.id, { uploadId, ...(comment ? { comment } : {}) }, { headers, signal: controller.signal });
      // With a file the API answers 202 with the ingest job; a 200 Document would mean no new version was queued.
      if (!('ingestJobId' in accepted)) {
        await invalidateDocument(qc, doc.id);
        onDone(null);
        return;
      }
      setStep({ kind: 'processing', jobId: accepted.ingestJobId });
    } catch (err) {
      if (controller.signal.aborted) return;
      idempotencyKey.current = newIdempotencyKey();
      setStep({ kind: 'failed', message: isVersionConflict(err) ? t('checkin.conflict') : problemMessage(err, t) });
    }
  };

  const busy = step.kind === 'uploading' || step.kind === 'processing';
  const stage = job.data?.stage;

  return (
    <Dialog title={t('checkin.title', { name: doc.name })} isOpen isDismissable={!busy} onOpenChange={(open) => !open && onClose()}>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        {step.kind === 'form' || step.kind === 'failed' ? (
          <>
            {step.kind === 'failed' && (
              <Banner tone="danger" role="alert" title={t('checkin.failedTitle')}>
                {step.message}
              </Banner>
            )}
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-ink" id="checkin-file-label">
                {t('checkin.newFile')}
              </span>
              {file ? (
                <div className="flex items-center gap-2 p-2 border border-control rounded-control">
                  <Icon name="document" className="text-muted" />
                  <span className="flex-1 truncate text-ink" data-testid="checkin-file">
                    {file.name}
                  </span>
                  <IconButton aria-label={t('checkin.removeFile', { name: file.name })} onPress={() => setFile(null)}>
                    <Icon name="close" />
                  </IconButton>
                </div>
              ) : (
                <div>
                  <FileTrigger acceptedFileTypes={ACCEPTED_TYPES} onSelect={(files) => setFile(files?.[0] ?? null)}>
                    <Button aria-describedby="checkin-file-hint">
                      <Icon name="plus" />
                      {t('checkin.chooseFile')}
                    </Button>
                  </FileTrigger>
                </div>
              )}
              <span id="checkin-file-hint" className="text-xs text-muted">
                {t('checkin.fileHint')}
              </span>
            </div>
            <TextAreaField label={t('checkin.comment')} value={comment} onChange={setComment} maxLength={2000} />
            <div className="flex justify-end gap-2">
              <Button onPress={onClose}>{t('items.cancel')}</Button>
              <Button type="submit" variant="primary">
                {file ? t('checkin.submitWithFile') : t('checkin.submitUnlock')}
              </Button>
            </div>
          </>
        ) : step.kind === 'uploading' ? (
          <Progress
            label={file?.name ?? ''}
            value={file?.size ? Math.round((step.loaded / file.size) * 100) : 0}
            valueLabel={t('upload.uploading', { percent: file?.size ? Math.round((step.loaded / file.size) * 100) : 0 })}
          />
        ) : (
          <div className="flex flex-col gap-2" role="status">
            <p className="m-0 text-ink font-semibold">{t('checkin.processing')}</p>
            <Progress
              label={file?.name ?? ''}
              tone="pipeline"
              valueLabel={stage ? t('upload.processingStage', { stage: t(`stage.${stage}`, { defaultValue: stage }) }) : t('upload.queuedForProcessing')}
            />
          </div>
        )}
      </form>
    </Dialog>
  );
}
