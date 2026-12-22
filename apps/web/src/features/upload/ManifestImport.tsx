import { ApiError, newIdempotencyKey, submitIngestBatch, type BatchSubmitResult, type ManifestRowError } from '@dms/api-client';
import { Banner, Button, Icon, TextField } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { FileTrigger } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';

/** How many row errors the report lists before "…and N more" (a 2000-row manifest can have that many). */
const SHOWN_ERRORS = 100;

interface Report {
  ok: boolean;
  rowCount: number;
  errors: string[];
  errorRows: number;
}

const report = (r: BatchSubmitResult): Report => ({
  ok: r.ok,
  rowCount: r.rowCount,
  errors: r.errors.map((e: ManifestRowError) => e.text),
  errorRows: new Set(r.errors.map((e) => e.line)).size,
});

/** The row errors of a refused import (`400 VALIDATION_FAILED`, `errors[{path: 'row 57', message}]`). */
function refusal(e: unknown): Report | null {
  if (!(e instanceof ApiError) || e.code !== 'VALIDATION_FAILED') return null;
  const errors = (e.problem.errors as Array<{ path?: string; message?: string }> | undefined) ?? [];
  if (!errors.length) return null;
  return { ok: false, rowCount: 0, errors: errors.map((x) => `${x.path ?? ''}${x.path ? ': ' : ''}${x.message ?? ''}`), errorRows: errors.length };
}

export interface ManifestImportProps {
  onBack: () => void;
  /** The batch was created: open its view. */
  onImported: (batchId: string) => void;
}

/**
 * "Import with manifest" (T10.40): a CSV manifest and a ZIP (or an inbox prefix), a dry run that lists the row errors by CSV line, then the
 * import (all or nothing). The import carries one Idempotency-Key per file selection, so a double click or a retry never imports twice.
 */
export function ManifestImport({ onBack, onImported }: ManifestImportProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [manifest, setManifest] = useState<File | null>(null);
  const [archive, setArchive] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [result, setResult] = useState<Report | null>(null);
  const [dryRan, setDryRan] = useState(false);
  const key = useRef(newIdempotencyKey());

  const reset = () => {
    setResult(null);
    setDryRan(false);
    key.current = newIdempotencyKey();
  };
  const body = (dryRun: boolean) => ({ manifest: manifest as Blob, archive: archive as Blob, dryRun, ...(name.trim() ? { name: name.trim() } : {}) });

  const dry = useMutation({
    mutationFn: () => submitIngestBatch(body(true)),
    onSuccess: (r) => {
      setResult(report(r));
      setDryRan(true);
    },
    onError: (e) => {
      setResult(refusal(e));
      setDryRan(false);
    },
  });
  const run = useMutation({
    mutationFn: () => submitIngestBatch(body(false), key.current),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/ingest/batches'] });
      if (r.batch) onImported(r.batch.id);
    },
    onError: (e) => setResult(refusal(e)),
  });

  const ready = !!manifest && !!archive;
  const failed = result && !result.ok;
  const error = (dry.error && !result ? dry.error : null) ?? (run.error && !result ? run.error : null);

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-fg">{t('manifest.intro')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink" id="manifest-file-label">
            {t('manifest.manifestFile')}
          </span>
          <FileTrigger
            acceptedFileTypes={['text/csv', '.csv']}
            onSelect={(f) => {
              setManifest(f?.[0] ?? null);
              reset();
            }}
          >
            <Button aria-describedby="manifest-file-name">
              <Icon name="plus" />
              {t('manifest.chooseManifest')}
            </Button>
          </FileTrigger>
          <bdi id="manifest-file-name" className="text-xs text-muted truncate">
            {manifest?.name ?? t('manifest.none')}
          </bdi>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink" id="archive-file-label">
            {t('manifest.archiveFile')}
          </span>
          <FileTrigger
            acceptedFileTypes={['application/zip', '.zip']}
            onSelect={(f) => {
              setArchive(f?.[0] ?? null);
              reset();
            }}
          >
            <Button aria-describedby="archive-file-name">
              <Icon name="plus" />
              {t('manifest.chooseArchive')}
            </Button>
          </FileTrigger>
          <bdi id="archive-file-name" className="text-xs text-muted truncate">
            {archive?.name ?? t('manifest.none')}
          </bdi>
        </div>
      </div>
      <TextField label={t('manifest.name')} value={name} onChange={setName} />

      <div aria-live="polite" className="flex flex-col gap-2">
        {result?.ok && dryRan && <Banner tone="success">{t('manifest.dryOk', { count: result.rowCount })}</Banner>}
        {failed && (
          <Banner tone="danger" role="alert">
            {t('manifest.dryFailed', { count: result.errors.length, rows: result.errorRows })}
          </Banner>
        )}
        {error && (
          <Banner tone="danger" role="alert">
            {t('manifest.importFailed')}: {problemMessage(error, t)}
          </Banner>
        )}
      </div>
      {failed && result.errors.length > 0 && (
        <section aria-label={t('manifest.errorsTitle')} className="flex flex-col gap-1">
          <h3 className="m-0 text-sm font-semibold text-ink">{t('manifest.errorsTitle')}</h3>
          <ul className="m-0 ps-5 max-h-60 overflow-auto text-sm text-fg" data-testid="manifest-errors">
            {result.errors.slice(0, SHOWN_ERRORS).map((text, i) => (
              <li key={i}>
                <bdi>{text}</bdi>
              </li>
            ))}
          </ul>
          {result.errors.length > SHOWN_ERRORS && <p className="m-0 text-xs text-muted">{t('manifest.moreErrors', { count: result.errors.length - SHOWN_ERRORS })}</p>}
          <p className="m-0 text-xs text-muted">{t('manifest.stale')}</p>
        </section>
      )}

      <div className="flex justify-end gap-2">
        <Button onPress={onBack}>{t('manifest.back')}</Button>
        <Button isDisabled={!ready || run.isPending} isPending={dry.isPending} onPress={() => dry.mutate()}>
          {dry.isPending ? t('manifest.checking') : t('manifest.dryRun')}
        </Button>
        <Button variant="primary" isDisabled={!ready || dry.isPending || !!failed} isPending={run.isPending} onPress={() => run.mutate()}>
          <Icon name="upload" />
          {run.isPending ? t('manifest.importing') : t('manifest.import')}
        </Button>
      </div>
    </div>
  );
}
