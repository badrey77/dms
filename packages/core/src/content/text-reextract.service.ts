import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Env } from '@dms/config';
import { newId, type OcrPage, type TextReextractAccepted, type TextReextractRequest } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { defineQueue, type JobQueue } from '@dms/queue';
import { RequestContext } from '../context/request-context.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { ContentService, type PageRecord } from './content.service.js';
import { IMAGING_PORT, ImagingError, type CallOptions, type ImagingPort } from './imaging.client.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, type PipeAccessPort, type PipeAuditPort } from './ports.js';
import { RenditionService, type StoredBlobRef } from './rendition.service.js';
import { JSON_UTF8, NATIVE_MIMES, OCR_PARAMS_HASH, PDF, TEXT_LAYER_PARAMS_HASH, TEXT_PLAIN } from './renditions.js';
import { TextLayerService, type StoredPageText } from './text-layer.service.js';
import { PIPE_JOB_QUEUE } from './tokens.js';
import { VolumeRegistry, type VolumeInfo } from './volume-registry.js';

export interface TextReextractJob {
  folderId?: string;
  documentId?: string;
  requestedBy: string;
}

/**
 * `text.reextract`: one queued or running job per singleton key (queue policy `exclusive`). A retry starts over; pages whose
 * text did not change are left alone.
 */
export const TEXT_REEXTRACT = defineQueue<TextReextractJob>('text.reextract', {
  policy: 'exclusive',
  retryLimit: 2,
  retryDelay: 60,
  expireInSeconds: 12 * 3600,
});

export interface TextReextractStats {
  documents: number;
  pagesReplaced: number;
  pagesUnchanged: number;
  /** Pages where the new extraction found nothing but text was stored before: the old text is kept. */
  pagesKept: number;
  skippedRedacted: number;
  failed: number;
}

const BATCH = 50;
/** As the `ocr` stage (kept here: the content context does not import the pipeline). */
const OCR_PAGES = 10;

interface Row {
  id: string;
  page_no: number;
  kind: 'ocr_text' | 'ocr_words';
  params_hash: string;
  blob_sha256: string;
  size_bytes: string | number;
  produced_by: string;
  created_at: Date;
}

/**
 * Re-extraction of the stored page text (after an extraction or OCR fix). The text renditions of a page keep their identity
 * (params hash): the old rows are replaced in one transaction and their blobs become garbage. `produced_by` and `created_at`
 * are carried over, so the monthly OCR page meter does not move. Only derived text changes: originals, redacted copies and
 * filing are not touched, so records and documents on legal hold are included. Versions that have redaction runs are skipped.
 */
@Injectable()
export class TextReextractService {
  readonly #log = new Logger('TextReextractService');

  constructor(
    private readonly db: TenantDb,
    private readonly database: DatabaseService,
    private readonly ctx: RequestContext,
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly volumes: VolumeRegistry,
    private readonly textLayer: TextLayerService,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(ENV) private readonly env: Pick<Env, 'OCR_FALLBACK_LANGUAGE'>,
  ) {}

  /** `POST /admin/text/reextract` (`admin.pipeline`). */
  async request(req: TextReextractRequest): Promise<TextReextractAccepted> {
    const principal = this.ctx.requirePrincipal();
    if (!(await this.access.hasPermission(principal, 'admin.pipeline')))
      throw new AppError('PERMISSION_REQUIRED', 'Needs admin.pipeline', { permission: ['admin.pipeline'] });
    const tenantId = this.ctx.requireTenant().id;
    const { folderId, documentId } = req;
    await this.queue.createQueue(TEXT_REEXTRACT);
    return this.db.tx(async (trx) => {
      if (documentId) {
        const d = await trx.selectFrom('document').select('id').where('id', '=', documentId).where('deleted_at', 'is', null).where('status', 'not in', ['trashed', 'disposed']).executeTakeFirst();
        if (!d) throw new AppError('NOT_FOUND', 'Document not found');
      }
      if (folderId) {
        const f = await trx.selectFrom('folder').select('id').where('id', '=', folderId).where('deleted_at', 'is', null).executeTakeFirst();
        if (!f) throw new AppError('NOT_FOUND', 'Folder not found');
      }
      const jobId = await this.queue.send(
        TEXT_REEXTRACT,
        { requestedBy: principal.userId, ...(folderId && { folderId }), ...(documentId && { documentId }) },
        { tenantId, tx: trx, singletonKey: documentId ? `text.reextract:${tenantId}:${documentId}` : `text.reextract:${tenantId}` },
      );
      if (!jobId) throw new AppError('CONFLICT', 'A text re-extraction is already queued or running');
      await this.audit.record(trx, {
        action: 'text.reextract_requested',
        actorId: principal.userId,
        resourceType: documentId ? 'document' : 'text_reextract',
        resourceId: documentId ?? jobId,
        ...(documentId && { documentId }),
        details: { jobId, ...(folderId && { folderId }) },
      });
      return { jobId };
    });
  }

  /** The job (worker): walks the current versions in batches; one transaction per version for the writes. */
  async run(tenantId: string, jobId: string, job: TextReextractJob, opts: CallOptions = {}): Promise<TextReextractStats> {
    const stats: TextReextractStats = { documents: 0, pagesReplaced: 0, pagesUnchanged: 0, pagesKept: 0, skippedRedacted: 0, failed: 0 };
    const run = <T>(fn: (trx: Tx) => Promise<T>) => this.database.db.tx({ tenantId }, fn);
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const docs = await run((trx) => this.batch(trx, job, after));
      for (const d of docs) {
        opts.signal?.throwIfAborted();
        try {
          await this.version(run, tenantId, job.requestedBy, d, stats, opts);
        } catch (e) {
          // The sidecar or the database being away fails the job (it is retried); one unreadable version does not.
          if (e instanceof ImagingError ? e.retryable : !(e instanceof AppError)) throw e;
          stats.failed += 1;
          this.#log.warn(`tenant ${tenantId} version ${d.versionId}: text not re-extracted (${(e as Error).message})`);
        }
      }
      if (docs.length < BATCH) break;
      after = docs.at(-1)!.documentId;
    }
    await run((trx) =>
      this.audit.record(trx, {
        action: 'text.reextracted',
        actorId: null,
        resourceType: job.documentId ? 'document' : 'text_reextract',
        resourceId: job.documentId ?? jobId,
        ...(job.documentId && { documentId: job.documentId }),
        details: { jobId, requestedBy: job.requestedBy, ...(job.folderId && { folderId: job.folderId }), ...stats },
      }),
    );
    return stats;
  }

  private async batch(trx: Tx, job: TextReextractJob, after: string) {
    const one = job.documentId ? sql`and d.id = ${job.documentId}::uuid` : sql``;
    const scope = job.folderId
      ? sql`and f.path <@ (select path from folder where id = ${job.folderId}::uuid)`
      : sql``;
    const { rows } = await sql<{ document_id: string; version_id: string; sha256: string; mime: string }>`
      select d.id as document_id, v.id as version_id, v.original_blob_sha256 as sha256, v.mime
        from document d
        join folder f on f.id = d.folder_id
        join document_version v on v.id = d.current_version_id
       where d.deleted_at is null and d.status not in ('captured', 'processing', 'trashed', 'disposed')
         and d.id > ${after}::uuid ${one} ${scope}
       order by d.id limit ${BATCH}`.execute(trx);
    return rows.map((r) => ({ documentId: r.document_id, versionId: r.version_id, sha256: r.sha256, mime: r.mime }));
  }

  private async redacted(trx: Tx, versionId: string): Promise<boolean> {
    return !!(await trx.selectFrom('redaction_run').select('id').where('version_id', '=', versionId).limit(1).executeTakeFirst());
  }

  private async textRows(trx: Tx, versionId: string): Promise<Row[]> {
    return (await trx
      .selectFrom('rendition')
      .select(['id', 'page_no', 'kind', 'params_hash', 'blob_sha256', 'size_bytes', 'produced_by', 'created_at'])
      .where('version_id', '=', versionId)
      .where('kind', 'in', ['ocr_text', 'ocr_words'])
      .where('params_hash', 'in', [TEXT_LAYER_PARAMS_HASH, OCR_PARAMS_HASH])
      .orderBy('page_no')
      .execute()) as Row[];
  }

  private async version(
    run: <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>,
    tenantId: string,
    userId: string,
    d: { documentId: string; versionId: string; sha256: string; mime: string },
    stats: TextReextractStats,
    opts: CallOptions,
  ): Promise<void> {
    const plan = await run(async (trx) => {
      const rows = await this.textRows(trx, d.versionId);
      if (rows.length === 0) return undefined; // never extracted: the first read extracts with the current code
      if (await this.redacted(trx, d.versionId)) return 'redacted' as const;
      const words = rows.filter((r) => r.kind === 'ocr_words');
      const ocr = words.filter((r) => r.params_hash === OCR_PARAMS_HASH);
      const ocrPages = new Set(ocr.map((r) => r.page_no));
      // Images have no text layer; their (empty) text-layer rows stay.
      const layerPages =
        d.mime === PDF || !NATIVE_MIMES.has(d.mime)
          ? words.filter((r) => r.params_hash === TEXT_LAYER_PARAMS_HASH && !ocrPages.has(r.page_no)).map((r) => r.page_no)
          : [];
      const ocrBlobs: { pageNo: number; words: StoredBlobRef }[] = [];
      for (const r of ocr) ocrBlobs.push({ pageNo: r.page_no, words: await this.renditions.locate(trx, r.blob_sha256) });
      return {
        layerPages,
        ocr: ocrBlobs,
        pages: await this.content.pages(trx, d.versionId),
        layerSource: layerPages.length ? await this.renditions.locateRenderable(trx, d.versionId, d.sha256) : undefined,
        ocrSource: ocr.length ? await this.ocrSource(trx, d.versionId, d.sha256) : undefined,
        derived: await this.volumes.forRole(trx, 'derived'),
      };
    });
    if (plan === undefined) return;
    if (plan === 'redacted') {
      stats.skippedRedacted += 1;
      return;
    }
    stats.documents += 1;

    const results: { source: 'text_layer' | 'ocr'; stored: StoredPageText[]; engine: string }[] = [];
    if (plan.layerSource) {
      const r = await this.textLayer.extract(
        { bucket: plan.layerSource.bucket, key: plan.layerSource.key },
        'pdf',
        plan.pages.length,
        { ...opts, pages: plan.layerPages },
      );
      results.push({ source: 'text_layer', stored: await this.textLayer.storeBlobs(plan.derived, tenantId, r.pages), engine: r.engine });
    }
    if (plan.ocrSource) {
      // Each page is read again with the language it was read with.
      const byLanguage = new Map<string, number[]>();
      for (const p of plan.ocr) {
        const lang = (await this.textLayer.loadWords(p)).lang ?? 'auto';
        byLanguage.set(lang, [...(byLanguage.get(lang) ?? []), p.pageNo]);
      }
      const pages: OcrPage[] = [];
      let engine = 'none';
      for (const [languages, pageNos] of byLanguage) {
        for (let i = 0; i < pageNos.length; i += OCR_PAGES) {
          const res = await this.imaging.ocr(
            {
              source: { bucket: plan.ocrSource.bucket, key: plan.ocrSource.key },
              pages: pageNos.slice(i, i + OCR_PAGES),
              languages,
              defaultLanguage: this.env.OCR_FALLBACK_LANGUAGE,
              autoRotate: true,
              searchablePdf: false,
            },
            opts,
          );
          pages.push(...res.pages);
          engine = res.engine.version;
        }
      }
      results.push({ source: 'ocr', stored: await this.textLayer.storeOcrBlobs(plan.derived, tenantId, pages), engine });
    }

    await run(async (trx) => {
      if (await this.redacted(trx, d.versionId)) return; // redaction requested meanwhile
      const current = await this.textRows(trx, d.versionId);
      for (const res of results) {
        const pageNos = await this.replace(trx, tenantId, plan.derived, d.versionId, current, res, stats);
        if (pageNos.length === 0) continue;
        // Emitted also when nothing changed: the search projection is rebuilt with the current folding.
        await this.textLayer.emitExtracted(trx, {
          tenantId,
          userId,
          documentId: d.documentId,
          versionId: d.versionId,
          pageCount: plan.pages.length,
          created: pageNos,
          stored: res.stored,
          source: res.source,
        });
      }
    });
  }

  /** Swaps the two rows of each page whose text changed; returns the pages looked at that still exist. */
  private async replace(
    trx: Tx,
    tenantId: string,
    derived: VolumeInfo,
    versionId: string,
    current: Row[],
    res: { source: 'text_layer' | 'ocr'; stored: StoredPageText[]; engine: string },
    stats: TextReextractStats,
  ): Promise<number[]> {
    const params = res.source === 'ocr' ? OCR_PARAMS_HASH : TEXT_LAYER_PARAMS_HASH;
    const done: number[] = [];
    for (const p of res.stored) {
      const rows = current.filter((r) => r.page_no === p.pageNo && r.params_hash === params);
      const text = rows.find((r) => r.kind === 'ocr_text');
      const words = rows.find((r) => r.kind === 'ocr_words');
      if (!text || !words) continue; // purged meanwhile
      done.push(p.pageNo);
      if (text.blob_sha256 === p.text.sha256 && words.blob_sha256 === p.words.sha256) {
        stats.pagesUnchanged += 1;
        continue;
      }
      if (!p.hasText && Number(text.size_bytes) > 0) {
        stats.pagesKept += 1;
        continue;
      }
      const deleted = await trx.deleteFrom('rendition').where('id', 'in', [text.id, words.id]).returning('id').execute();
      if (deleted.length !== 2) throw new Error(`text renditions of version ${versionId} page ${p.pageNo} changed concurrently`);
      await this.content.registerBlobs(
        trx,
        tenantId,
        [
          { ...p.text, mime: TEXT_PLAIN },
          { ...p.words, mime: JSON_UTF8 },
        ].map((b) => ({ sha256: b.sha256, volumeId: derived.id, storageKey: b.key, sizeBytes: b.bytes, mime: b.mime, scanStatus: 'not_scanned', scanEngineVersion: null })),
      );
      await trx
        .insertInto('rendition')
        .values(
          [
            { old: text, blob: p.text, contentType: TEXT_PLAIN },
            { old: words, blob: p.words, contentType: JSON_UTF8 },
          ].map(({ old, blob, contentType }) => ({
            tenant_id: tenantId,
            id: newId(),
            version_id: versionId,
            page_no: p.pageNo,
            kind: old.kind,
            blob_sha256: blob.sha256,
            params_hash: params,
            produced_by: old.produced_by,
            produced_by_version: res.engine,
            content_type: contentType,
            size_bytes: blob.bytes,
            created_at: old.created_at,
          })),
        )
        .execute();
      await this.setPointer(trx, versionId, p.pageNo, p.hasText ? p.text.sha256 : null);
      stats.pagesReplaced += 1;
    }
    return done;
  }

  private async setPointer(trx: Tx, versionId: string, pageNo: number, sha256: PageRecord['textBlobSha256']): Promise<void> {
    await trx.updateTable('page').set({ text_blob_sha256: sha256 }).where('version_id', '=', versionId).where('page_no', '=', pageNo).execute();
  }

  /** What the `ocr` stage read: the cleaned PDF of the version's ingest job if it still exists, else the renderable original. */
  private async ocrSource(trx: Tx, versionId: string, originalSha256: string): Promise<StoredBlobRef> {
    const { rows } = await sql<{ sha: string }>`
      select r.output ->> 'cleanedPdf' as sha
        from ingest_stage_run r join ingest_job j on j.id = r.job_id
       where j.version_id = ${versionId} and r.stage = 'cleanup' and r.status = 'done' and r.output ->> 'cleanedPdf' is not null
         and exists (select 1 from file_blob b where b.sha256 = r.output ->> 'cleanedPdf')
       order by r.attempt desc limit 1`.execute(trx);
    return rows[0] ? this.renditions.locate(trx, rows[0].sha) : this.renditions.locateRenderable(trx, versionId, originalSha256);
  }
}
