import { OCR_LANGUAGE_CHOICES, isIngestFinal } from '@dms/api-client';
import { Banner, Button, Dialog, Icon, IconButton, Option, Progress, Select } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { FileTrigger } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { ingestErrorMessage, problemMessage } from '../../lib/problems';
import { invalidateFolder, useIngestJob } from '../documents/queries';
import { FolderPicker } from '../files/FolderPicker';
import { fromInput, hasFiles, readDropped } from './dropped';
import { ManifestImport } from './ManifestImport';
import { createUploader, type PickedFile } from './uploader';
import { intlLocale } from '../../app/i18n';

/** Accepted originals (T1.24, T8.22): PDF, TIFF, JPEG, PNG, Office, HTML and e-mail. The scan stage sniffs the real type. */
export const ACCEPTED_TYPES = [
  'application/pdf',
  'image/tiff',
  'image/jpeg',
  'image/png',
  '.pdf',
  '.tif',
  '.tiff',
  '.jpg',
  '.jpeg',
  '.png',
  '.docx',
  '.xlsx',
  '.pptx',
  '.odt',
  '.html',
  '.htm',
  '.eml',
];

type EntryState = 'queued' | 'uploading' | 'paused' | 'retrying' | 'submitted' | 'failed';

interface Entry {
  key: string;
  name: string;
  relativePath?: string;
  size: number;
  state: EntryState;
  loaded: number;
  jobId?: string;
  error?: string;
}

type Outcome = 'pending' | 'done' | 'failed';

/** `inherit` sends no language: the folder's setting, then the workspace default, then the environment decide. */
export const INHERIT = 'inherit';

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
function FileRow({ entry, folderId, onOutcome, onRetry }: { entry: Entry; folderId: string; onOutcome: (key: string, o: Outcome) => void; onRetry: (key: string) => void }) {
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
  } else if (entry.state === 'paused') {
    value = entry.size ? Math.round((entry.loaded / entry.size) * 100) : 0;
    valueLabel = t('upload.paused', { percent: value });
  } else if (entry.state === 'retrying') {
    value = entry.size ? Math.round((entry.loaded / entry.size) * 100) : 0;
    valueLabel = t('upload.retrying', { percent: value });
  } else if (entry.state === 'uploading') {
    value = entry.size ? Math.round((entry.loaded / entry.size) * 100) : 0;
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
    valueLabel = t('upload.failed', { reason: ingestErrorMessage((data.failure ?? data.errors.at(-1)) as never, t) });
  } else {
    tone = 'pipeline';
    valueLabel = data.stage ? t('upload.processingStage', { stage: t(`stage.${data.stage}`, { defaultValue: data.stage }) }) : t('upload.queuedForProcessing');
  }

  useEffect(() => onOutcome(entry.key, outcome), [entry.key, outcome, onOutcome]);

  const label = entry.relativePath ?? entry.name;
  return (
    <li className="flex items-center gap-3 py-2 border-b border-subtle last:border-b-0" data-testid="upload-row">
      <Icon
        name={outcome === 'failed' ? 'alert' : outcome === 'done' ? 'check' : 'document'}
        className={outcome === 'failed' ? 'text-danger' : outcome === 'done' ? 'text-success' : 'text-muted'}
      />
      <Progress label={label} value={value} valueLabel={valueLabel} tone={tone} />
      {entry.state === 'failed' && !entry.jobId && (
        <Button onPress={() => onRetry(entry.key)} aria-label={t('upload.retryFile', { name: entry.name })}>
          {t('upload.retry')}
        </Button>
      )}
    </li>
  );
}

export interface UploadDialogProps {
  folderId: string;
  folderName: string;
  /** Ancestors of the folder (root first): open in the destination picker. */
  pathIds?: string[];
  /** Files dropped on the folder view: they are listed already. */
  initialFiles?: PickedFile[];
  onClose: () => void;
}

/**
 * Upload drawer (S12, T8.40, D-27). Uppy (core + AWS S3) does the resumable part uploads against the API's presigned URLs (retries, pause
 * while offline, resume of the parts left); each file then becomes an ingest job and shows its stage until the document is active or the
 * job failed (reason shown). Folders keep their relative paths (subfolders are created under the destination). The OCR language defaults
 * to the folder / workspace setting.
 */
export function UploadDialog({ folderId, folderName, pathIds = [], initialFiles, onClose }: UploadDialogProps) {
  const { t, i18n } = useTranslation();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [started, setStarted] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [destination, setDestination] = useState({ id: folderId, name: folderName });
  const [choosing, setChoosing] = useState(false);
  const [ocr, setOcr] = useState<string>(INHERIT);
  const [offline, setOffline] = useState(typeof navigator !== 'undefined' && !navigator.onLine);
  const [dragging, setDragging] = useState(false);
  const [manifestMode, setManifestMode] = useState(false);
  const navigate = useNavigate();
  const alive = useRef(true);
  const dest = useRef(destination);
  dest.current = destination;
  const ocrRef = useRef(ocr);
  ocrRef.current = ocr;

  const update = useCallback((key: string, patch: Partial<Entry>) => setEntries((all) => all.map((e) => (e.key === key ? { ...e, ...patch } : e))), []);

  const uploader = useMemo(
    () =>
      createUploader({
        getDestination: () => dest.current.id,
        getOcrLanguage: () => (ocrRef.current === INHERIT ? undefined : ocrRef.current),
        onJob: (key, jobId) => update(key, { state: 'submitted', jobId }),
        onFailed: (key, e) => update(key, { state: 'failed', error: problemMessage(e, t) }),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [update],
  );
  const { uppy } = uploader;

  useEffect(() => {
    const onProgress = (file: { id: string } | undefined, p: { bytesUploaded: number | boolean }) =>
      file && update(file.id, { state: 'uploading', loaded: typeof p.bytesUploaded === 'number' ? p.bytesUploaded : 0 });
    const onRetry = (file: { id: string }) => update(file.id, { state: 'retrying' });
    const onError = (file: { id: string } | undefined, error: { message: string }) => file && update(file.id, { state: 'failed', error: error.message });
    const onSuccess = (file: { id: string; size: number | null } | undefined) => file && update(file.id, { loaded: file.size ?? 0 });
    uppy.on('upload-progress', onProgress);
    uppy.on('upload-retry', onRetry);
    uppy.on('upload-error', onError);
    uppy.on('upload-success', onSuccess);
    alive.current = true;
    return () => {
      uppy.off('upload-progress', onProgress);
      uppy.off('upload-retry', onRetry);
      uppy.off('upload-error', onError);
      uppy.off('upload-success', onSuccess);
      // StrictMode runs the cleanup once right after mounting: only a real unmount stops the transfers.
      alive.current = false;
      setTimeout(() => {
        if (!alive.current) uppy.cancelAll();
      }, 0);
    };
  }, [uppy, update]);

  // Offline: pause the transfers (nothing is lost, the parts left go on when the network is back).
  useEffect(() => {
    const down = () => {
      setOffline(true);
      uppy.pauseAll();
      setEntries((all) => all.map((e) => (e.state === 'uploading' || e.state === 'retrying' ? { ...e, state: 'paused' } : e)));
    };
    const up = () => {
      setOffline(false);
      uppy.resumeAll();
      setEntries((all) => all.map((e) => (e.state === 'paused' ? { ...e, state: 'uploading' } : e)));
    };
    window.addEventListener('offline', down);
    window.addEventListener('online', up);
    return () => {
      window.removeEventListener('offline', down);
      window.removeEventListener('online', up);
    };
  }, [uppy]);

  const addFiles = useCallback(
    (picked: PickedFile[]) => {
      const added: Entry[] = [];
      for (const { file, relativePath } of picked) {
        try {
          const key = uppy.addFile({ name: file.name, type: file.type, data: file, meta: relativePath ? { relativePath } : {}, source: 'drawer' });
          added.push({ key, name: file.name, relativePath, size: file.size, state: 'queued', loaded: 0 });
        } catch {
          // Uppy refuses a duplicate (same name, size and date): it is already in the list.
        }
      }
      if (added.length) setEntries((all) => [...all, ...added]);
    },
    [uppy],
  );

  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    if (initialFiles?.length) addFiles(initialFiles);
  }, [initialFiles, addFiles]);

  const start = () => {
    setStarted(true);
    setEntries((all) => all.map((e) => (e.state === 'queued' ? { ...e, state: 'uploading' } : e)));
    void uppy.upload();
  };
  const retry = (key: string) => {
    update(key, { state: 'uploading', error: undefined });
    void uppy.retryUpload(key);
  };
  const remove = (key: string) => {
    uppy.removeFile(key);
    setEntries((all) => all.filter((e) => e.key !== key));
  };

  const onOutcome = useRef((key: string, o: Outcome) => setOutcomes((prev) => (prev[key] === o ? prev : { ...prev, [key]: o }))).current;

  const done = entries.filter((e) => outcomes[e.key] === 'done').length;
  const failed = entries.filter((e) => outcomes[e.key] === 'failed').length;
  const allSettled = started && entries.length > 0 && done + failed === entries.length;
  // Closing stops byte transfers still running; jobs already submitted keep running on the server.
  const transferring = started && entries.some((e) => e.state === 'queued' || e.state === 'uploading' || e.state === 'paused' || e.state === 'retrying');

  const onDrop = async (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDragging(false);
    addFiles(await readDropped(e.dataTransfer));
  };

  if (manifestMode)
    return (
      <Dialog title={t('manifest.title')} isOpen onOpenChange={(open) => !open && onClose()} placement="end">
        <ManifestImport
          onBack={() => setManifestMode(false)}
          onImported={(id) => {
            onClose();
            void navigate(`/uploads/batches/${id}`);
          }}
        />
      </Dialog>
    );

  const languages = [{ id: INHERIT, label: t('ocr.languages.inherit') }, ...OCR_LANGUAGE_CHOICES.map((id) => ({ id: id as string, label: t(`ocr.languages.${id}`) }))];

  return (
    <Dialog
      title={t('upload.title', { folder: folderName })}
      isOpen
      onOpenChange={(open) => !open && onClose()}
      isDismissable={!started || allSettled}
      placement="end"
    >
      <div className="flex flex-col gap-4">
        {offline && started && <Banner tone="warning">{t('upload.offline')}</Banner>}

        {!started && (
          <div
            className={`flex flex-col items-start gap-2 p-4 border-2 border-dashed rounded-card ${dragging ? 'border-ink bg-selected' : 'border-control'}`}
            data-testid="upload-dropzone"
            onDragOver={(e) => {
              if (hasFiles(e.dataTransfer)) {
                e.preventDefault();
                setDragging(true);
              }
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => void onDrop(e)}
          >
            <p className="m-0 text-fg">{t('upload.hint')}</p>
            <div className="flex flex-wrap gap-2">
              <FileTrigger allowsMultiple acceptedFileTypes={ACCEPTED_TYPES} onSelect={(f) => addFiles(fromInput(f as FileList | null))}>
                <Button>
                  <Icon name="plus" />
                  {t('upload.chooseFiles')}
                </Button>
              </FileTrigger>
              <FileTrigger acceptDirectory onSelect={(f) => addFiles(fromInput(f as FileList | null))}>
                <Button>
                  <Icon name="folder" />
                  {t('upload.chooseFolder')}
                </Button>
              </FileTrigger>
              {entries.length === 0 && (
                <Button onPress={() => setManifestMode(true)}>
                  <Icon name="template" />
                  {t('manifest.entry')}
                </Button>
              )}
            </div>
            <p className="m-0 text-xs text-muted">{t('upload.dropHint')}</p>
          </div>
        )}

        {!started && (
          <section className="flex flex-col gap-3" aria-label={t('upload.options')}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-fg">
                {t('upload.destination')}: <strong className="text-ink">{destination.name}</strong>
              </span>
              <Button aria-expanded={choosing} onPress={() => setChoosing((v) => !v)}>
                {t('upload.changeDestination')}
              </Button>
            </div>
            {choosing && (
              <div className="border border-subtle rounded-card p-1 max-h-60 overflow-auto">
                <FolderPicker
                  label={t('upload.destinationTree')}
                  selected={destination.id}
                  pathIds={pathIds}
                  onSelect={(f) => setDestination({ id: f.id, name: f.name || folderName })}
                />
              </div>
            )}
            <Select
              label={t('ocr.language')}
              description={t('ocr.languageHint')}
              selectedKey={ocr}
              onSelectionChange={(k) => setOcr(String(k))}
              items={languages}
            >
              {(o) => <Option id={o.id}>{o.label}</Option>}
            </Select>
          </section>
        )}

        {entries.length > 0 &&
          (started ? (
            <>
              <p className="m-0 text-fg" role="status">
                {allSettled ? t('upload.summaryDone', { done, failed }) : t('upload.summaryRunning', { done: done + failed, total: entries.length })}
              </p>
              <ul className="m-0 p-0 list-none max-h-80 overflow-auto" aria-label={t('upload.files')}>
                {entries.map((entry) => (
                  <FileRow key={entry.key} entry={entry} folderId={destination.id} onOutcome={onOutcome} onRetry={retry} />
                ))}
              </ul>
            </>
          ) : (
            <ul className="m-0 p-0 list-none max-h-80 overflow-auto" aria-label={t('upload.selectedFiles')}>
              {entries.map((entry) => (
                <li key={entry.key} className="flex items-center gap-3 py-1.5 border-b border-subtle last:border-b-0">
                  <Icon name="document" className="text-muted shrink-0" />
                  <bdi className="flex-1 min-w-0 truncate text-ink">{entry.relativePath ?? entry.name}</bdi>
                  <span className="text-muted text-xs whitespace-nowrap">{formatSize(entry.size, intlLocale(i18n.language))}</span>
                  <IconButton aria-label={t('upload.remove', { name: entry.name })} onPress={() => remove(entry.key)}>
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
              <Button variant="primary" isDisabled={entries.length === 0} onPress={start}>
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
