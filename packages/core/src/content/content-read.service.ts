import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { PagePreset, PageText, RenditionList, StreamableRenditionKind } from '@dms/contracts';
import type { BlobStore, TenantKey } from '@dms/storage';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { ContentService } from './content.service.js';
import { RedactionService, type ViewFlags, type ViewVariant } from './redaction.service.js';
import { PIPE_ACCESS_PORT, type PipeAccessPort } from './ports.js';
import { RenditionService, type StoredBlobRef } from './rendition.service.js';
import { NORMALIZED_PDF_PARAMS_HASH, PDF } from './renditions.js';
import { TextLayerService } from './text-layer.service.js';
import { BLOB_STORE } from './tokens.js';

export interface StreamedContent {
  body: Readable;
  contentType: string;
  contentLength: number;
  /** Strong validator: the sha256 of the bytes (content-addressed, so it never changes). */
  etag: string;
  /** The version has redaction runs: the bytes depend on the caller, so the response must be revalidated on every use (no shared or stale cache). */
  gated?: boolean;
}

/**
 * A whole file or one byte range of it (RFC 9110 §14): `status` 200 (whole), 206 (`range` set) or 416 (the
 * range starts past the end; no body, `Content-Range: bytes * /size`).
 */
export interface RangedContent {
  status: 200 | 206 | 416;
  body?: Readable;
  contentType: string;
  /** Bytes in the body. */
  contentLength: number;
  /** Total size of the file. */
  size: number;
  range?: { start: number; end: number };
  etag: string;
  filename: string;
  gated?: boolean;
}

/**
 * Content read API (T1.28). Every read loads the document through the access port (CORE
 * `DocumentAccessService`: 404 without READ_META, 403 without the right) inside the tenant transaction.
 * Page images are streamed through the API (`Cache-Control: private`); originals are handed out as a 60 s
 * presigned URL. Views and downloads are audited through the access port (CORE `DocumentAccessService.recordView/recordDownload`;
 * views are deduplicated there, D-11). Thumbnails are not views.
 */
@Injectable()
export class ContentReadService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    private readonly textLayer: TextLayerService,
    private readonly redaction: RedactionService,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** `GET /documents/{id}/pages/{n}?version=&size=`. */
  async page(
    documentId: string,
    pageNo: number,
    preset: PagePreset,
    versionNo?: number,
    flags: ViewFlags = {},
  ): Promise<StreamedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, view, stored } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const view = await this.redaction.resolveView(trx, ref, flags);
      const count = await this.content.pageCount(trx, ref.versionId);
      if (count === 0)
        throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
      if (pageNo > count) throw new AppError('NOT_FOUND', `The document has ${count} page(s)`);
      // Thumbnails (rails, grids) are not views of the content.
      if (preset !== 'thumb')
        await this.access.recordView(trx, ref, { page: pageNo, size: preset, ...viewDetails(view) });
      const stored =
        view.kind === 'redacted'
          ? await this.redaction.lookupPage(trx, ref.versionId, pageNo, preset, view.revision)
          : await this.renditions.lookup(trx, ref.versionId, pageNo, preset);
      return { ref, view, stored };
    });
    const blob =
      stored ??
      (view.kind === 'redacted'
        ? await this.redaction.getOrCreatePage((fn) => this.db.tx(fn), tenantId, view, ref.versionId, pageNo, preset)
        : await this.renditions.getOrCreatePage(
            (fn) => this.db.tx(fn),
            tenantId,
            ref.versionId,
            ref.blobSha256,
            pageNo,
            preset,
          ));
    return this.stream(blob, view.gated);
  }

  /** `GET /documents/{id}/thumbnail?version=`: thumbnail of page 1. */
  async thumbnail(documentId: string, versionNo?: number, flags: ViewFlags = {}): Promise<StreamedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, view, stored, count } = await this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const view = await this.redaction.resolveView(trx, ref, flags);
      return {
        ref,
        view,
        count: await this.content.pageCount(trx, ref.versionId),
        stored:
          view.kind === 'redacted'
            ? await this.redaction.lookupPage(trx, ref.versionId, 1, 'thumb', view.revision)
            : await this.renditions.lookup(trx, ref.versionId, 1, 'thumb'),
      };
    });
    if (!stored && count === 0)
      throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
    const blob =
      stored ??
      (view.kind === 'redacted'
        ? await this.redaction.getOrCreatePage((fn) => this.db.tx(fn), tenantId, view, ref.versionId, 1, 'thumb')
        : await this.renditions.getOrCreatePage(
            (fn) => this.db.tx(fn),
            tenantId,
            ref.versionId,
            ref.blobSha256,
            1,
            'thumb',
          ));
    return this.stream(blob, view.gated);
  }

  /**
   * `GET /documents/{id}/content?version=&disposition=`: a presigned URL (inline needs READ_CONTENT, attachment DOWNLOAD).
   * A redacted copy is handed out as its PDF (`<name>-redacted.pdf`), never as the original.
   */
  async contentUrl(
    documentId: string,
    disposition: 'inline' | 'attachment',
    versionNo?: number,
    flags: ViewFlags = {},
  ): Promise<string> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(
        trx,
        userId,
        documentId,
        disposition === 'inline' ? 'readContent' : 'download',
        versionNo,
      );
      const view = await this.redaction.resolveView(trx, ref, flags);
      const blob = view.kind === 'redacted' ? await this.redaction.pdf(trx, view) : await this.renditions.locate(trx, ref.blobSha256);
      const details = { disposition, content: view.kind === 'redacted' ? 'redacted' : 'original', ...viewDetails(view) };
      if (disposition === 'inline') await this.access.recordView(trx, ref, details);
      else await this.access.recordDownload(trx, ref, details);
      const filename = view.kind === 'redacted' ? redactedFilename(ref) : (ref.originalFilename ?? ref.documentName);
      const presigned = await this.store.presignGet(
        { bucket: blob.bucket, key: blob.key as TenantKey },
        {
          expiresInSeconds: this.env.CONTENT_URL_TTL_SECONDS,
          responseContentDisposition: contentDisposition(disposition, filename),
          responseContentType: view.kind === 'redacted' ? PDF : ref.mime,
        },
      );
      return presigned.url;
    });
  }

  /**
   * `GET /documents/{id}/content?disposition=inline&version=` (T3.23): the original streamed through the API
   * with HTTP Range support, for pdf.js. READ_CONTENT; audited as a view (deduplicated by CORE, so the many
   * range requests of one reading count once). A redacted copy is streamed as its PDF.
   */
  async inline(
    documentId: string,
    range: string | undefined,
    ifRange: string | undefined,
    versionNo?: number,
    flags: ViewFlags = {},
  ): Promise<RangedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const { ref, view, blob } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const view = await this.redaction.resolveView(trx, ref, flags);
      const blob = view.kind === 'redacted' ? await this.redaction.pdf(trx, view) : await this.renditions.locate(trx, ref.blobSha256);
      await this.access.recordView(trx, ref, { disposition: 'inline', content: view.kind === 'redacted' ? 'redacted' : 'original', ...viewDetails(view) });
      return { ref, view, blob };
    });
    return view.kind === 'redacted'
      ? this.ranged(blob, PDF, redactedFilename(ref), range, ifRange, true)
      : this.ranged(blob, ref.mime, ref.originalFilename ?? ref.documentName, range, ifRange, view.gated);
  }

  /**
   * `GET /documents/{id}/renditions/{kind}?version=` (T3.23): a document-level rendition streamed with Range.
   * `normalized_pdf` is the PDF pdf.js reads: the converted PDF of an image, or the original of a PDF (a PDF is
   * its own normalized form in v1); for a caller who may only read the redacted copy it IS the redacted PDF.
   * `redacted_pdf` is the latest redacted copy for anyone who may read the version. 404 when the version has none (yet).
   * READ_CONTENT; audited as a view.
   */
  async renditionContent(
    documentId: string,
    kind: StreamableRenditionKind,
    range: string | undefined,
    ifRange: string | undefined,
    versionNo?: number,
    flags: ViewFlags = {},
  ): Promise<RangedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const { ref, view, blob } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const view = await this.redaction.resolveView(trx, ref, kind === 'redacted_pdf' ? { redacted: true } : flags);
      let blob: StoredBlobRef;
      if (view.kind === 'redacted') {
        blob = await this.redaction.pdf(trx, view);
      } else {
        const r = await this.content.findRendition(trx, ref.versionId, kind, null, NORMALIZED_PDF_PARAMS_HASH);
        const sha = r?.blobSha256 ?? (ref.mime === PDF ? ref.blobSha256 : undefined);
        if (!sha) throw new AppError('NOT_FOUND', `This version has no ${kind} rendition`);
        blob = await this.renditions.locate(trx, sha);
      }
      await this.access.recordView(trx, ref, { disposition: 'inline', content: kind, ...viewDetails(view) });
      return { ref, view, blob };
    });
    const base = (ref.originalFilename ?? ref.documentName).replace(/\.[^.]*$/, '');
    return this.ranged(blob, PDF, view.kind === 'redacted' ? `${base}-redacted.pdf` : `${base}.pdf`, range, ifRange, view.gated);
  }

  /**
   * `GET /documents/{id}/pages/{n}/text?version=` (T3.23): the page's text and word boxes. Versions processed
   * before T3.21 have their page text extracted on first request (single-flight). READ_CONTENT; a view.
   * The redacted copy's text is the OCR of the burned raster: it never holds a redacted word.
   */
  async pageText(documentId: string, pageNo: number, versionNo?: number, flags: ViewFlags = {}): Promise<PageText> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, view, count, at } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const view = await this.redaction.resolveView(trx, ref, flags);
      const count = await this.content.pageCount(trx, ref.versionId);
      if (count === 0)
        throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
      if (pageNo > count) throw new AppError('NOT_FOUND', `The document has ${count} page(s)`);
      await this.access.recordView(trx, ref, { page: pageNo, content: 'text', ...viewDetails(view) });
      const at =
        view.kind === 'redacted'
          ? await this.redaction.pageText(trx, ref.versionId, pageNo, view.revision)
          : await this.textLayer.locate(trx, ref.versionId, pageNo);
      return { ref, view, count, at };
    });
    if (view.kind === 'redacted') {
      if (at) return this.redaction.loadPageText(pageNo, at);
      return { pageNo, text: '', words: [], confidence: null, source: 'ocr', truncated: false };
    }
    const located =
      at ??
      (await this.textLayer.getOrCreatePage((fn) => this.db.tx(fn), {
        tenantId,
        userId,
        documentId: ref.documentId,
        versionId: ref.versionId,
        originalSha256: ref.blobSha256,
        mime: ref.mime,
        pageNo,
        pageCount: count,
      }));
    return this.textLayer.load(pageNo, located);
  }

  /**
   * `GET /documents/{id}/renditions?version=`. A caller who may only read the redacted copy sees only its renditions (never
   * the original's page images, text or normalized PDF), and `variants` says which copies the caller may switch between.
   */
  async list(documentId: string, versionNo?: number): Promise<RenditionList> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const state = await this.redaction.stateOf(trx, ref);
      const rows = await this.content.listRenditions(trx, ref.versionId);
      const onlyRedacted = state.redaction.state !== 'none' && !state.redaction.canViewUnredacted;
      const keep = onlyRedacted ? this.redaction.redactedRowFilter(state.redaction.revision) : () => true;
      return {
        items: rows
          .filter(keep)
          .map((r) => ({
            id: r.id,
            versionNo: ref.versionNo,
            kind: r.kind,
            pageNo: r.pageNo,
            contentType: r.contentType,
            size: r.sizeBytes,
            createdAt: r.createdAt.toISOString(),
          })),
        variants: state.variants,
        redaction: state.redaction,
      };
    });
  }

  private async ranged(
    blob: StoredBlobRef,
    contentType: string,
    filename: string,
    rangeHeader: string | undefined,
    ifRange: string | undefined,
    gated = false,
  ): Promise<RangedContent> {
    const etag = `"${blob.sha256}"`;
    const size = blob.sizeBytes;
    // If-Range (RFC 9110 §13.1.5): a range only applies to the representation the client already has.
    const range = ifRange === undefined || ifRange.trim() === etag ? parseRange(rangeHeader, size) : undefined;
    const base = { contentType, size, etag, filename, gated };
    if (range === 'unsatisfiable') return { ...base, status: 416, contentLength: 0 };
    const loc = { bucket: blob.bucket, key: blob.key as TenantKey };
    if (!range || size === 0) {
      const res = await this.store.get(loc);
      return { ...base, status: 200, body: res.body, contentLength: res.contentLength };
    }
    const res = await this.store.get(loc, { range });
    return {
      ...base,
      status: 206,
      body: res.body,
      contentLength: res.contentLength,
      range: res.range ?? range,
    };
  }

  private async stream(blob: StoredBlobRef, gated = false): Promise<StreamedContent> {
    const res = await this.store.get({ bucket: blob.bucket, key: blob.key as TenantKey });
    return {
      body: res.body,
      contentType: blob.contentType,
      contentLength: res.contentLength,
      etag: `"${blob.sha256}"`,
      gated,
    };
  }
}

function viewDetails(view: ViewVariant): Record<string, unknown> {
  return view.kind === 'redacted' ? { variant: 'redacted', revision: view.revision } : {};
}

/** `<name>-redacted.pdf`: a redacted copy is always a PDF, whatever the original was. */
function redactedFilename(ref: { originalFilename: string | null; documentName: string }): string {
  return `${(ref.originalFilename ?? ref.documentName).replace(/\.[^.]*$/, '')}-redacted.pdf`;
}

/** RFC 6266 with an RFC 5987 UTF-8 filename and an ASCII fallback. */
export function contentDisposition(type: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * One `bytes=` range of a `size`-byte file (RFC 9110 §14.1.2): `start-end`, `start-` or `-suffix`. Returns
 * undefined when the header is absent, malformed or asks for several ranges (the whole file is then sent, as
 * the RFC allows), and 'unsatisfiable' when the range starts at or past the end.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
  if (!header) return undefined;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return undefined;
  const [, first, last] = m;
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (last !== '' && Number(last) < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return { start, end };
}
