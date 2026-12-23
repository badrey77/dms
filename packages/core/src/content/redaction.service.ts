import { documentFacts } from '../repository/document-facts.js';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Env } from '@dms/config';
import {
  newId,
  type ApplyRedactions,
  type PagePreset,
  type PageText,
  type RedactionAccepted,
  type RedactionRun,
  type RedactionRunList,
  type RedactionState,
  type RenditionVariant,
  type TextMatch,
  type TextMatchList,
} from '@dms/contracts';
import { RedactionApplied, RedactionFailed, RedactionRequested, RedactionStarted, RenditionCreated, createEvent } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { defineQueue, type JobQueue } from '@dms/queue';
import { RequestContext } from '../context/request-context.js';
import { OCR_SETTINGS_PORT, type OcrSettingsPort } from '../pipeline/ocr-language.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { ContentService } from './content.service.js';
import { IMAGING_PORT, ImagingError, type ImagingPort } from './imaging.client.js';
import {
  PIPE_ACCESS_PORT,
  PIPE_AUDIT_PORT,
  PIPE_EVENTS_PORT,
  type ContentVersionRef,
  type PipeAccessPort,
  type PipeAuditPort,
  type PipeEventsPort,
} from './ports.js';
import { RenditionService, type StoredBlobRef, type TxRunner } from './rendition.service.js';
import {
  PDF,
  REDACTION_PRODUCED_BY,
  WEBP,
  redactedImageParamsHash,
  redactedOcrParamsHash,
  redactedPdfParamsHash,
} from './renditions.js';
import { TextLayerService } from './text-layer.service.js';
import { PIPE_JOB_QUEUE } from './tokens.js';
import { VolumeRegistry } from './volume-registry.js';

/** `redaction.run` (T11.20): burn one run. Tenant queue; the payload is only the run id (the row holds the rest). */
export const REDACTION_RUN = defineQueue<{ runId: string }>('redaction.run', { retryLimit: 3, retryDelay: 30, expireInSeconds: 30 * 60 });

/** The sidecar burns at most this many pages in one call (it keeps every page in memory and OCRs it). */
export const MAX_REDACTION_PAGES = 100;
/** Pages per `/render` call of the redacted PDF. */
const RENDER_CHUNK = 50;
const MAX_MATCHES = 500;

const log = new Logger('RedactionService');

/** Which copy of a version a content read serves. */
export type ViewVariant =
  /** `gated`: the version has redaction runs, so the bytes depend on who asks (never cache them for another user). */
  | { kind: 'original'; gated: boolean }
  | { kind: 'redacted'; gated: true; revision: number; runId: string; pdfSha256: string; pageCount: number };

export interface ViewFlags {
  original?: boolean | undefined;
  redacted?: boolean | undefined;
}

interface RunRow {
  id: string;
  document_id: string;
  version_id: string;
  version_no: number;
  revision: number;
  status: string;
  reason: string;
  requested_by: string;
  mark_ids: string[];
  boxes: unknown;
  redacted_pdf_sha256: string | null;
  page_count: number | null;
  error_code: string | null;
  error_message: string | null;
  requested_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}
const RUN_COLUMNS = [
  'id', 'document_id', 'version_id', 'version_no', 'revision', 'status', 'reason', 'requested_by', 'mark_ids', 'boxes',
  'redacted_pdf_sha256', 'page_count', 'error_code', 'error_message', 'requested_at', 'started_at', 'completed_at',
] as const;

interface Box {
  markId: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Redaction burn-in (T11.01, T11.20; D-18, MASTER_PLAN §R5). The marks are `annotation` rows of type `redaction` (Phase 6).
 *
 *  - `apply` (REDACT): freezes the version's pending marks into a `redaction_run` (revision n), emits `redaction.requested`
 *    and enqueues `redaction.run` in the same transaction.
 *  - `run` (worker): the sidecar `/redact` burns EVERY mark of the version (earlier applied ones too) into an image-only PDF
 *    and re-OCRs it; this service renders page images and thumbnails of that PDF, stores its text, then in ONE transaction
 *    records the renditions, turns the marks `applied` (immutable), completes the run and emits `rendition.created` and
 *    `redaction.applied`. The copy and the status change are never visible apart.
 *  - `resolveView` decides which copy every content read serves: a caller without VIEW_UNREDACTED only ever gets the
 *    redacted copy (`409 REDACTION_PENDING` until it exists); `?original=true` needs VIEW_UNREDACTED.
 */
@Injectable()
export class RedactionService {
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
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
    @Inject(ENV) private readonly env: Pick<Env, 'OCR_DEFAULT_LANGUAGE' | 'OCR_FALLBACK_LANGUAGE'>,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue?: JobQueue,
    @Optional() @Inject(OCR_SETTINGS_PORT) private readonly settings?: OcrSettingsPort,
  ) {}

  // ---------------------------------------------------------------------------------------------------------- apply

  /** `POST /documents/{id}/versions/{n}/redactions/apply`. */
  async apply(documentId: string, versionNo: number, input: ApplyRedactions): Promise<RedactionAccepted> {
    const me = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    const queue = this.queue;
    await queue.createQueue(REDACTION_RUN);
    return this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, me, documentId, 'redact', versionNo);
      // One apply at a time per version: the row lock serializes concurrent requests.
      await sql`select 1 from document_version where id = ${ref.versionId} for update`.execute(trx);
      const open = await trx
        .selectFrom('redaction_run')
        .select(['id', 'revision'])
        .where('version_id', '=', ref.versionId)
        .where('status', 'in', ['requested', 'running'])
        .executeTakeFirst();
      if (open) throw new AppError('REDACTION_IN_PROGRESS', `Redaction r${open.revision} of this version is still running`);
      const marks = await trx
        .selectFrom('annotation')
        .select(['id', 'page_no', 'geometry', 'status'])
        .where('version_id', '=', ref.versionId)
        .where('type', '=', 'redaction')
        .orderBy('page_no')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const pending = marks.filter((m) => m.status === 'pending');
      if (pending.length === 0) throw new AppError('NO_PENDING_REDACTIONS', 'This version has no pending redaction marks');
      const pageCount = await this.content.pageCount(trx, ref.versionId);
      if (pageCount === 0) throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
      if (pageCount > MAX_REDACTION_PAGES)
        throw new AppError('REDACTION_TOO_LARGE', `Redaction takes at most ${MAX_REDACTION_PAGES} pages; this version has ${pageCount}`);
      const last = await trx
        .selectFrom('redaction_run')
        .select(sql<number>`max(revision)`.as('rev'))
        .where('version_id', '=', ref.versionId)
        .executeTakeFirst();
      const revision = (last?.rev ?? 0) + 1;
      const boxes: Box[] = marks.map((m) => {
        const g = m.geometry as { page: number; x: number; y: number; w: number; h: number };
        return { markId: m.id, page: g.page, x: g.x, y: g.y, w: g.w, h: g.h };
      });
      const runId = newId();
      await trx
        .insertInto('redaction_run')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id: runId,
          document_id: documentId,
          version_id: ref.versionId,
          version_no: ref.versionNo,
          revision,
          reason: input.reason,
          requested_by: me,
          mark_ids: sql`${sql.val(pending.map((m) => m.id))}::uuid[]` as never,
          boxes: JSON.stringify(boxes),
        })
        .execute();
      await this.audit.record(trx, {
        action: 'redaction.requested',
        actorId: me,
        resourceType: 'redaction_run',
        resourceId: runId,
        documentId,
        versionNo: ref.versionNo,
        details: { name: ref.documentName, revision, reason: input.reason, markCount: pending.length, totalMarks: marks.length },
      });
      await this.events.emit(trx, this.event(RedactionRequested, tenantId, me, runId, ref.documentId, ref.versionId, ref.versionNo, revision, { markCount: pending.length }));
      await queue.send(REDACTION_RUN, { runId }, { tenantId, userId: me, tx: trx });
      return { operationId: runId, revision, status: 'requested' as const, markCount: pending.length };
    });
  }

  /** `GET /documents/{id}/versions/{n}/redactions`: the runs of a version, newest first. */
  async list(documentId: string, versionNo: number): Promise<RedactionRunList> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, me, documentId, 'readContent', versionNo);
      const rows = await trx.selectFrom('redaction_run').select(RUN_COLUMNS).where('version_id', '=', ref.versionId).orderBy('revision', 'desc').execute();
      const ids = [...new Set(rows.map((r) => r.requested_by))];
      // `in ()` is a syntax error: a version without runs must not query users at all.
      const users = ids.length ? await trx.selectFrom('user').select(['id', 'display_name', 'email']).where('id', 'in', ids).execute() : [];
      const byId = new Map(users.map((u) => [u.id, u]));
      return {
        versionNo: ref.versionNo,
        items: rows.map((r) => {
          const u = byId.get(r.requested_by);
          return toRunDto(r as unknown as RunRow, u ? { id: u.id, displayName: u.display_name, email: u.email } : null);
        }),
      };
    });
  }

  // ------------------------------------------------------------------------------------------------- view selection

  /**
   * Which copy of the version a read serves (see the class comment). Called inside the read's transaction with the version
   * `loadVersion` resolved. Versions that were never sent to redaction cost one indexed lookup and are served as before.
   */
  async resolveView(trx: Tx, ref: ContentVersionRef, flags: ViewFlags = {}): Promise<ViewVariant> {
    if (flags.original && flags.redacted) throw new AppError('VALIDATION_FAILED', '`original` and `redacted` cannot be combined');
    const runs = await trx
      .selectFrom('redaction_run')
      .select(['id', 'revision', 'status', 'redacted_pdf_sha256', 'page_count'])
      .where('version_id', '=', ref.versionId)
      .orderBy('revision', 'desc')
      .execute();
    if (runs.length === 0) return { kind: 'original', gated: false };
    const can = canViewUnredacted(ref);
    const done = runs.find((r) => r.status === 'completed' && r.redacted_pdf_sha256);
    const redacted = (): ViewVariant => {
      if (!done) throw new AppError('REDACTION_PENDING', 'The redacted copy is not ready yet');
      return { kind: 'redacted', gated: true, revision: done.revision, runId: done.id, pdfSha256: done.redacted_pdf_sha256!, pageCount: done.page_count ?? 0 };
    };
    if (flags.original) {
      if (!can) {
        await this.deny(ref, 'original');
        throw new AppError('ACL_DENIED', 'The original of a redacted version needs the VIEW_UNREDACTED right');
      }
      return { kind: 'original', gated: true };
    }
    if (flags.redacted) return redacted();
    return can ? { kind: 'original', gated: true } : redacted();
  }

  /**
   * Which rendition rows a caller who may only read the redacted copy gets to list: the latest completed revision's PDF, page
   * images, thumbnails and text, nothing of the original (page images, normalized PDF, OCR of the original, ...).
   */
  redactedRowFilter(revision: number | null): (r: { kind: string; paramsHash: string }) => boolean {
    if (revision === null) return () => false;
    const presets: PagePreset[] = ['thumb', 'view', 'zoom'];
    const hashes = new Set([redactedPdfParamsHash(revision), redactedOcrParamsHash(revision), ...presets.map((p) => redactedImageParamsHash(revision, p))]);
    return (r) => ['redacted_pdf', 'redacted_page_image', 'ocr_text', 'ocr_words'].includes(r.kind) && hashes.has(r.paramsHash);
  }

  /** What the caller may switch between, and where the version stands (for `GET /renditions`). */
  async stateOf(trx: Tx, ref: ContentVersionRef): Promise<{ variants: RenditionVariant[]; redaction: RedactionState }> {
    const can = canViewUnredacted(ref);
    const runs = await trx
      .selectFrom('redaction_run')
      .select(['id', 'revision', 'status', 'completed_at'])
      .where('version_id', '=', ref.versionId)
      .orderBy('revision', 'desc')
      .execute();
    const done = runs.find((r) => r.status === 'completed');
    const active = runs.find((r) => r.status === 'requested' || r.status === 'running');
    const variants: RenditionVariant[] = [];
    if (can || runs.length === 0) variants.push({ kind: 'original', revision: null, createdAt: null });
    if (done) variants.push({ kind: 'redacted', revision: done.revision, createdAt: done.completed_at?.toISOString() ?? null });
    return {
      variants,
      redaction: {
        state: runs.length === 0 ? 'none' : done ? 'applied' : 'pending',
        revision: done?.revision ?? null,
        canViewUnredacted: can,
        activeRun: active ? { id: active.id, revision: active.revision, status: active.status as 'requested' | 'running' } : null,
      },
    };
  }

  // ------------------------------------------------------------------------------------------------ redacted content

  /** A stored page image or thumbnail of a redacted copy. */
  async lookupPage(trx: Tx, versionId: string, pageNo: number, preset: PagePreset, revision: number): Promise<StoredBlobRef | undefined> {
    const r = await this.content.findRendition(trx, versionId, 'redacted_page_image', pageNo, redactedImageParamsHash(revision, preset));
    return r ? this.renditions.locate(trx, r.blobSha256) : undefined;
  }

  /** The redacted page image, rendering it from the redacted PDF on first request (the `zoom` preset). */
  async getOrCreatePage(tx: TxRunner, tenantId: string, view: Extract<ViewVariant, { kind: 'redacted' }>, versionId: string, pageNo: number, preset: PagePreset): Promise<StoredBlobRef> {
    const paramsHash = redactedImageParamsHash(view.revision, preset);
    return this.renditions.getOrCreate(
      tx,
      tenantId,
      { versionId, kind: 'redacted_page_image', pageNo, paramsHash },
      (trx) => this.lookupPage(trx, versionId, pageNo, preset, view.revision),
      async () => {
        const { source, derived } = await tx(async (trx) => ({
          source: await this.renditions.locate(trx, view.pdfSha256),
          derived: await this.volumes.forRole(trx, 'derived'),
        }));
        const { pages, engine } = await this.renditions.render({ bucket: source.bucket, key: source.key }, derived, tenantId, [pageNo], preset);
        return tx(async (trx) => {
          await this.recordImages(trx, tenantId, derived, versionId, view.revision, preset, pages, engine);
          const stored = await this.lookupPage(trx, versionId, pageNo, preset, view.revision);
          if (!stored) throw new AppError('INTERNAL', 'Rendition was not recorded');
          return stored;
        });
      },
    );
  }

  /** The redacted PDF of a view. */
  pdf(trx: Tx, view: Extract<ViewVariant, { kind: 'redacted' }>): Promise<StoredBlobRef> {
    return this.renditions.locate(trx, view.pdfSha256);
  }

  /** The text of one page of the redacted copy (OCR of the burned raster). */
  async pageText(trx: Tx, versionId: string, pageNo: number, revision: number): Promise<{ text: StoredBlobRef; words: StoredBlobRef } | undefined> {
    return this.textLayer.locateRedacted(trx, versionId, pageNo, revision);
  }

  async loadPageText(pageNo: number, at: { text: StoredBlobRef; words: StoredBlobRef }): Promise<PageText> {
    return this.textLayer.load(pageNo, at);
  }

  // ------------------------------------------------------------------------------------------------------- find text

  /**
   * `GET /documents/{id}/versions/{n}/text/find?q=`: where a phrase is on the pages, as boxes ready to become redaction marks.
   * Reads the same text as the Text view: a caller without VIEW_UNREDACTED searches the redacted copy.
   */
  async findText(documentId: string, versionNo: number, q: string, page?: number): Promise<TextMatchList> {
    const me = this.ctx.requirePrincipal().userId;
    const wanted = normalizeFind(q);
    const { ref, view, count } = await this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, me, documentId, 'readContent', versionNo);
      const view = await this.resolveView(trx, ref);
      return { ref, view, count: await this.content.pageCount(trx, ref.versionId) };
    });
    if (count === 0) throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
    if (page !== undefined && page > count) throw new AppError('NOT_FOUND', `The document has ${count} page(s)`);
    const matches: TextMatch[] = [];
    let truncated = false;
    if (wanted.length > 0) {
      for (let p = page ?? 1; p <= (page ?? count) && !truncated; p++) {
        const at = await this.db.read((trx) => (view.kind === 'redacted' ? this.textLayer.locateRedacted(trx, ref.versionId, p, view.revision) : this.textLayer.locate(trx, ref.versionId, p)));
        if (!at) continue;
        const words = (await this.textLayer.loadWords(at)).words;
        for (const m of findInWords(words, wanted)) {
          if (matches.length >= MAX_MATCHES) {
            truncated = true;
            break;
          }
          matches.push({ page: p, text: m.text, boxes: m.boxes });
        }
      }
    }
    return { versionNo: ref.versionNo, query: q, matches, truncated };
  }

  // -------------------------------------------------------------------------------------------------------- the job

  /**
   * Worker entry point (`redaction.run`). Safe to retry: a completed run is skipped, and everything recorded is
   * insert-if-absent. A permanent refusal of the sidecar (corrupt file, unknown language, too many pages) fails the run at
   * once; transient errors are thrown for the queue to retry and fail the run on the last attempt.
   */
  async run(tenantId: string, runId: string, attempt: { retryCount: number; retryLimit: number; traceparent?: string | undefined; signal?: AbortSignal | undefined }): Promise<void> {
    const tx: TxRunner = (fn) => this.database.db.tx({ tenantId }, fn);
    const plan = await tx(async (trx) => {
      const run = (await trx.selectFrom('redaction_run').select(RUN_COLUMNS).where('id', '=', runId).forUpdate().executeTakeFirst()) as RunRow | undefined;
      if (!run || run.status === 'completed' || run.status === 'failed') return undefined;
      const version = (await sql<{ original_blob_sha256: string }>`select original_blob_sha256 from document_version where id = ${run.version_id}`.execute(trx)).rows[0]!;
      const facts = await documentFacts(trx, run.document_id);
      if (run.status === 'requested') {
        await trx.updateTable('redaction_run').set({ status: 'running', started_at: sql<Date>`now()` }).where('id', '=', runId).execute();
        await this.events.emit(trx, this.event(RedactionStarted, tenantId, run.requested_by, run.id, run.document_id, run.version_id, run.version_no, run.revision, {}));
      }
      const folderLanguage = await (facts ? this.settings?.folderLanguage?.(trx, facts.folderId) : undefined);
      const language = folderLanguage ?? (await this.settings?.tenantLanguage?.(trx)) ?? this.env.OCR_DEFAULT_LANGUAGE;
      return {
        run,
        language,
        source: await this.renditions.locateRenderable(trx, run.version_id, version.original_blob_sha256),
        derived: await this.volumes.forRole(trx, 'derived'),
      };
    });
    if (!plan) return;
    const { run, derived } = plan;
    const opts = { ...(attempt.traceparent && { traceparent: attempt.traceparent }), ...(attempt.signal && { signal: attempt.signal }) };
    try {
      const boxes = (run.boxes as Box[]).map((b) => ({ page: b.page, x: b.x, y: b.y, w: b.w, h: b.h }));
      const res = await this.imaging.redact(
        {
          source: { bucket: plan.source.bucket, key: plan.source.key },
          boxes,
          languages: plan.language,
          defaultLanguage: this.env.OCR_FALLBACK_LANGUAGE,
          autoRotate: true,
          output: { bucket: derived.bucket, keyPrefix: this.renditions.tenantRoot(derived, tenantId) },
        },
        opts,
      );
      const pdf = { bucket: derived.bucket, key: res.key };
      const rendered = new Map<PagePreset, Awaited<ReturnType<RenditionService['render']>>['pages']>();
      let renderEngine = res.engine.version;
      for (const preset of ['view', 'thumb'] as const) {
        const all: Awaited<ReturnType<RenditionService['render']>>['pages'] = [];
        for (let i = 1; i <= res.pageCount; i += RENDER_CHUNK) {
          const nos = Array.from({ length: Math.min(RENDER_CHUNK, res.pageCount - i + 1) }, (_, k) => i + k);
          const r = await this.renditions.render(pdf, derived, tenantId, nos, preset, opts);
          all.push(...r.pages);
          renderEngine = r.engine;
        }
        rendered.set(preset, all);
      }
      const stored = await this.textLayer.storeOcrBlobs(derived, tenantId, res.pages);
      await tx(async (trx) => {
        const current = await trx.selectFrom('redaction_run').select('status').where('id', '=', runId).forUpdate().executeTakeFirstOrThrow();
        if (current.status === 'completed') return;
        await this.content.registerBlob(trx, tenantId, {
          sha256: res.sha256,
          volumeId: derived.id,
          storageKey: res.key,
          sizeBytes: res.bytes,
          mime: PDF,
          scanStatus: 'not_scanned',
          scanEngineVersion: null,
        });
        await this.content.addRendition(trx, tenantId, {
          versionId: run.version_id,
          pageNo: null,
          kind: 'redacted_pdf',
          blobSha256: res.sha256,
          paramsHash: redactedPdfParamsHash(run.revision),
          producedBy: REDACTION_PRODUCED_BY,
          producedByVersion: res.engine.version,
          contentType: PDF,
          sizeBytes: res.bytes,
        });
        for (const [preset, pages] of rendered) await this.recordImages(trx, tenantId, derived, run.version_id, run.revision, preset, pages, renderEngine);
        await this.textLayer.recordRedacted(trx, tenantId, derived, run.version_id, run.revision, stored, res.engine.version);
        // The marks become immutable in the same transaction that makes the copy readable.
        await trx.updateTable('annotation').set({ status: 'applied' }).where('id', 'in', run.mark_ids).where('status', '=', 'pending').execute();
        await trx
          .updateTable('redaction_run')
          .set({ status: 'completed', redacted_pdf_sha256: res.sha256, page_count: res.pageCount, completed_at: sql<Date>`now()`, error_code: null, error_message: null })
          .where('id', '=', runId)
          .execute();
        await this.audit.record(trx, {
          action: 'redaction.applied',
          actorId: null,
          resourceType: 'redaction_run',
          resourceId: runId,
          documentId: run.document_id,
          versionNo: run.version_no,
          details: { revision: run.revision, reason: run.reason, markCount: run.mark_ids.length, pageCount: res.pageCount, requestedBy: run.requested_by },
        });
        for (const kind of ['redacted_pdf', 'redacted_page_image'] as const) {
          await this.events.emit(
            trx,
            createEvent(RenditionCreated, {
              tenantId,
              actor: { type: 'system', id: null, onBehalfOf: run.requested_by },
              aggregateId: run.version_id,
              documentId: run.document_id,
              payload: { versionId: run.version_id, kind, pageNos: kind === 'redacted_pdf' ? [] : Array.from({ length: res.pageCount }, (_, i) => i + 1) },
            }),
          );
        }
        await this.events.emit(trx, this.event(RedactionApplied, tenantId, run.requested_by, run.id, run.document_id, run.version_id, run.version_no, run.revision, { markCount: run.mark_ids.length, pageCount: res.pageCount }));
      });
    } catch (e) {
      const permanent = e instanceof ImagingError && !e.retryable;
      const last = attempt.retryCount >= attempt.retryLimit;
      if (permanent || last) {
        const code = e instanceof ImagingError ? e.code : 'INTERNAL';
        log.error(`redaction run ${runId} failed (${code}): ${e instanceof Error ? e.message : String(e)}`);
        await this.fail(tx, tenantId, run, code, e instanceof Error ? e.message : 'unexpected error');
        if (permanent) return;
      }
      throw e;
    }
  }

  private async fail(tx: TxRunner, tenantId: string, run: RunRow, code: string, message: string): Promise<void> {
    await tx(async (trx) => {
      const r = await trx
        .updateTable('redaction_run')
        .set({ status: 'failed', error_code: code, error_message: message.slice(0, 500) })
        .where('id', '=', run.id)
        .where('status', 'in', ['requested', 'running'])
        .returning('id')
        .executeTakeFirst();
      if (!r) return;
      await this.audit.record(trx, {
        action: 'redaction.failed',
        actorId: null,
        resourceType: 'redaction_run',
        resourceId: run.id,
        documentId: run.document_id,
        versionNo: run.version_no,
        details: { revision: run.revision, code, requestedBy: run.requested_by },
      });
      await this.events.emit(trx, this.event(RedactionFailed, tenantId, run.requested_by, run.id, run.document_id, run.version_id, run.version_no, run.revision, { code }));
    });
  }

  private async recordImages(
    trx: Tx,
    tenantId: string,
    derived: { id: string },
    versionId: string,
    revision: number,
    preset: PagePreset,
    pages: { pageNo: number; key: string; sha256: string; bytes: number; widthPx: number; heightPx: number }[],
    engine: string,
  ): Promise<void> {
    for (const p of pages) {
      await this.content.registerBlob(trx, tenantId, {
        sha256: p.sha256,
        volumeId: derived.id,
        storageKey: p.key,
        sizeBytes: p.bytes,
        mime: WEBP,
        scanStatus: 'not_scanned',
        scanEngineVersion: null,
      });
      await this.content.addRendition(trx, tenantId, {
        versionId,
        pageNo: p.pageNo,
        kind: 'redacted_page_image',
        blobSha256: p.sha256,
        paramsHash: redactedImageParamsHash(revision, preset),
        producedBy: REDACTION_PRODUCED_BY,
        producedByVersion: engine,
        contentType: WEBP,
        sizeBytes: p.bytes,
        widthPx: p.widthPx,
        heightPx: p.heightPx,
      });
    }
  }

  private async deny(ref: ContentVersionRef, what: string): Promise<void> {
    try {
      await this.db.tx((trx) =>
        this.audit.record(trx, {
          action: 'redaction.original_denied',
          actorId: this.ctx.principal?.userId ?? null,
          resourceType: 'document',
          resourceId: ref.documentId,
          documentId: ref.documentId,
          versionNo: ref.versionNo,
          details: { requested: what },
        }),
      );
    } catch (e) {
      log.warn(`audit of a denied original failed: ${(e as Error).message}`);
    }
  }

  private event<T extends typeof RedactionRequested | typeof RedactionStarted | typeof RedactionApplied | typeof RedactionFailed>(
    def: T,
    tenantId: string,
    userId: string,
    runId: string,
    documentId: string,
    versionId: string,
    versionNo: number,
    revision: number,
    extra: Record<string, unknown>,
  ) {
    return createEvent(def as never, {
      tenantId,
      actor: { type: 'user', id: userId },
      aggregateId: runId,
      documentId,
      payload: { runId, documentId, versionId, versionNo, revision, ...extra },
    } as never);
  }
}

/** The caller holds VIEW_UNREDACTED on the document (an adapter that reports no rights is treated as lacking it). */
export function canViewUnredacted(ref: Pick<ContentVersionRef, 'rights'>): boolean {
  return ref.rights?.includes('viewUnredacted') ?? false;
}

function toRunDto(r: RunRow, by: { id: string; displayName: string; email: string | null } | null): RedactionRun {
  return {
    id: r.id,
    documentId: r.document_id,
    versionNo: r.version_no,
    revision: r.revision,
    status: r.status as RedactionRun['status'],
    reason: r.reason,
    markCount: r.mark_ids.length,
    requestedBy: by,
    requestedAt: r.requested_at.toISOString(),
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    error: r.error_code ? { code: r.error_code, message: r.error_message ?? '' } : null,
  };
}

// ---------------------------------------------------------------------------------------------------- phrase finding

/** Letters and digits only, lower case, accents removed: "123-45-6789" and "123 45 6789" both read "123456789". */
export function normalizeFind(v: string): string {
  return v
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

interface FoundWord {
  t: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Occurrences of `wanted` (already normalised) in the words of a page. A match starts at the beginning of a word and ends at the
 * end of one, so "456" does not match inside "123456"; a phrase may span several words and lines. One box per line.
 */
export function findInWords(words: readonly FoundWord[], wanted: string): { text: string; boxes: { x: number; y: number; w: number; h: number }[] }[] {
  const norm = words.map((w) => normalizeFind(w.t));
  const starts: number[] = [];
  let joined = '';
  for (const n of norm) {
    starts.push(joined.length);
    joined += n;
  }
  const out: { text: string; boxes: { x: number; y: number; w: number; h: number }[] }[] = [];
  const startAt = new Map<number, number>();
  starts.forEach((s, i) => {
    if (norm[i]!.length > 0 && !startAt.has(s)) startAt.set(s, i);
  });
  const endsAt = new Map<number, number>();
  norm.forEach((n, i) => {
    if (n.length > 0) endsAt.set(starts[i]! + n.length, i);
  });
  let from = 0;
  for (;;) {
    const at = joined.indexOf(wanted, from);
    if (at < 0) break;
    from = at + 1;
    const first = startAt.get(at);
    const last = endsAt.get(at + wanted.length);
    if (first === undefined || last === undefined || last < first) continue;
    const hit = words.slice(first, last + 1);
    out.push({ text: hit.map((w) => w.t).join(' '), boxes: lineBoxes(hit) });
    from = at + wanted.length;
  }
  return out;
}

/** One box per text line: words whose vertical centres are within half a word height share a line. */
function lineBoxes(words: readonly FoundWord[]): { x: number; y: number; w: number; h: number }[] {
  const lines: FoundWord[][] = [];
  for (const w of words) {
    const line = lines.find((l) => Math.abs(l[0]!.y + l[0]!.h / 2 - (w.y + w.h / 2)) < Math.max(l[0]!.h, w.h) / 2);
    if (line) line.push(w);
    else lines.push([w]);
  }
  const pad = 0.002;
  const round = (n: number) => Math.round(n * 1e5) / 1e5;
  return lines.map((l) => {
    const x0 = Math.max(0, Math.min(...l.map((w) => w.x)) - pad);
    const y0 = Math.max(0, Math.min(...l.map((w) => w.y)) - pad);
    const x1 = Math.min(1, Math.max(...l.map((w) => w.x + w.w)) + pad);
    const y1 = Math.min(1, Math.max(...l.map((w) => w.y + w.h)) + pad);
    return { x: round(x0), y: round(y0), w: round(x1 - x0), h: round(y1 - y0) };
  });
}
