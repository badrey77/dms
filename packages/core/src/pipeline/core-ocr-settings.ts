import { Injectable } from '@nestjs/common';
import { sql, type Tx } from '@dms/db';
import type { OcrSettingsPort } from './ocr-language.js';

/**
 * CORE's {@link OcrSettingsPort} (T8.02): the nearest folder setting on the path from the target folder up to the root,
 * then the tenant default (through the `tenant_ocr_settings` view). Runs in the worker's tenant transaction.
 */
@Injectable()
export class CoreOcrSettings implements OcrSettingsPort {
  async folderLanguage(trx: Tx, folderId: string): Promise<string | undefined> {
    const r = await sql<{ ocr_language: string }>`
      select a.ocr_language
        from folder f join folder a on a.path @> f.path
       where f.id = ${folderId}::uuid and a.ocr_language is not null
       order by nlevel(a.path) desc
       limit 1`.execute(trx);
    return r.rows[0]?.ocr_language;
  }

  async tenantLanguage(trx: Tx): Promise<string | undefined> {
    const r = await sql<{ ocr_language: string | null }>`select ocr_language from tenant_ocr_settings`.execute(trx);
    return r.rows[0]?.ocr_language ?? undefined;
  }
}
