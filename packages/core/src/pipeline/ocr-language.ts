import type { Tx } from '@dms/db';
import type { IngestJobRow } from '../capture/ingest-jobs.js';

/**
 * Where the OCR language of a job comes from (T8.24), first match wins:
 * 1. the job option `ocrLanguage` (`POST /ingest` body or multipart field, stored in `ingest_job.options`);
 * 2. the target folder's `ocrLanguage` setting (CORE: {@link OcrSettingsPort.folderLanguage});
 * 3. the tenant default (CORE: {@link OcrSettingsPort.tenantLanguage});
 * 4. `OCR_DEFAULT_LANGUAGE` (env, default `auto`).
 * `auto` lets the sidecar detect the script per page (Arabic -> `ara+eng`, else `OCR_FALLBACK_LANGUAGE`).
 */
export interface OcrSettingsPort {
  folderLanguage?(trx: Tx, folderId: string): Promise<string | undefined>;
  tenantLanguage?(trx: Tx): Promise<string | undefined>;
}

export const OCR_SETTINGS_PORT = Symbol('OcrSettingsPort');

export async function resolveOcrLanguage(
  trx: Tx,
  job: Pick<IngestJobRow, 'options' | 'targetFolderId'>,
  settings: OcrSettingsPort | undefined,
  envDefault: string,
): Promise<{ language: string; source: 'job' | 'folder' | 'tenant' | 'default' }> {
  if (job.options.ocrLanguage) return { language: job.options.ocrLanguage, source: 'job' };
  const folder = job.targetFolderId ? await settings?.folderLanguage?.(trx, job.targetFolderId) : undefined;
  if (folder) return { language: folder, source: 'folder' };
  const tenant = await settings?.tenantLanguage?.(trx);
  if (tenant) return { language: tenant, source: 'tenant' };
  return { language: envDefault, source: 'default' };
}
