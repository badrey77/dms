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
  ): Promise<StreamedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, stored } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const count = await this.content.pageCount(trx, ref.versionId);
      if (count === 0)
        throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
      if (pageNo > count) throw new AppError('NOT_FOUND', `The document has ${count} page(s)`);
      // Thumbnails (rails, grids) are not views of the content.
      if (preset !== 'thumb')
        await this.access.recordView(trx, ref, { page: pageNo, size: preset });
      return { ref, stored: await this.renditions.lookup(trx, ref.versionId, pageNo, preset) };
    });
    const blob =
      stored ??
      (await this.renditions.getOrCreatePage(
        (fn) => this.db.tx(fn),
        tenantId,
        ref.versionId,
        ref.blobSha256,
        pageNo,
        preset,
      ));
    return this.stream(blob);
  }

  /** `GET /documents/{id}/thumbnail?version=`: thumbnail of page 1. */
  async thumbnail(documentId: string, versionNo?: number): Promise<StreamedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, stored, count } = await this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      return {
        ref,
        count: await this.content.pageCount(trx, ref.versionId),
        stored: await this.renditions.lookup(trx, ref.versionId, 1, 'thumb'),
      };
    });
    if (!stored && count === 0)
      throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
    const blob =
      stored ??
      (await this.renditions.getOrCreatePage(
        (fn) => this.db.tx(fn),
        tenantId,
        ref.versionId,
        ref.blobSha256,
        1,
        'thumb',
      ));
    return this.stream(blob);
  }

  /** `GET /documents/{id}/content?version=&disposition=`: a presigned URL (inline needs READ_CONTENT, attachment DOWNLOAD). */
  async contentUrl(
    documentId: string,
    disposition: 'inline' | 'attachment',
    versionNo?: number,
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
      const blob = await this.renditions.locate(trx, ref.blobSha256);
      const details = { disposition, content: 'original' };
      if (disposition === 'inline') await this.access.recordView(trx, ref, details);
      else await this.access.recordDownload(trx, ref, details);
      const filename = ref.originalFilename ?? ref.documentName;
      const presigned = await this.store.presignGet(
        { bucket: blob.bucket, key: blob.key as TenantKey },
        {
          expiresInSeconds: this.env.CONTENT_URL_TTL_SECONDS,
          responseContentDisposition: contentDisposition(disposition, filename),
          responseContentType: ref.mime,
        },
      );
      return presigned.url;
    });
  }

  /**
   * `GET /documents/{id}/content?disposition=inline&version=` (T3.23): the original streamed through the API
   * with HTTP Range support, for pdf.js. READ_CONTENT; audited as a view (deduplicated by CORE, so the many
   * range requests of one reading count once).
   */
  async inline(
    documentId: string,
    range: string | undefined,
    ifRange: string | undefined,
    versionNo?: number,
  ): Promise<RangedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const { ref, blob } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const blob = await this.renditions.locate(trx, ref.blobSha256);
      await this.access.recordView(trx, ref, { disposition: 'inline', content: 'original' });
      return { ref, blob };
    });
    return this.ranged(blob, ref.mime, ref.originalFilename ?? ref.documentName, range, ifRange);
  }

  /**
   * `GET /documents/{id}/renditions/{kind}?version=` (T3.23): a document-level rendition streamed with Range.
   * `normalized_pdf` is the PDF pdf.js reads: the converted PDF of an image, or the original of a PDF (a PDF is
   * its own normalized form in v1). 404 when the version has none (yet). READ_CONTENT; audited as a view.
   */
  async renditionContent(
    documentId: string,
    kind: StreamableRenditionKind,
    range: string | undefined,
    ifRange: string | undefined,
    versionNo?: number,
  ): Promise<RangedContent> {
    const userId = this.ctx.requirePrincipal().userId;
    const { ref, blob } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const r = await this.content.findRendition(trx, ref.versionId, kind, null, NORMALIZED_PDF_PARAMS_HASH);
      const sha = r?.blobSha256 ?? (ref.mime === PDF ? ref.blobSha256 : undefined);
      if (!sha) throw new AppError('NOT_FOUND', `This version has no ${kind} rendition`);
      await this.access.recordView(trx, ref, { disposition: 'inline', content: kind });
      return { ref, blob: await this.renditions.locate(trx, sha) };
    });
    const base = (ref.originalFilename ?? ref.documentName).replace(/\.[^.]*$/, '');
    return this.ranged(blob, PDF, `${base}.pdf`, range, ifRange);
  }

  /**
   * `GET /documents/{id}/pages/{n}/text?version=` (T3.23): the page's text and word boxes. Versions processed
   * before T3.21 have their page text extracted on first request (single-flight). READ_CONTENT; a view.
   */
  async pageText(documentId: string, pageNo: number, versionNo?: number): Promise<PageText> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const { ref, count, at } = await this.db.tx(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const count = await this.content.pageCount(trx, ref.versionId);
      if (count === 0)
        throw new AppError('SERVICE_UNAVAILABLE', 'The document is still being processed');
      if (pageNo > count) throw new AppError('NOT_FOUND', `The document has ${count} page(s)`);
      await this.access.recordView(trx, ref, { page: pageNo, content: 'text' });
      return { ref, count, at: await this.textLayer.locate(trx, ref.versionId, pageNo) };
    });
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

  /** `GET /documents/{id}/renditions?version=`. */
  async list(documentId: string, versionNo?: number): Promise<RenditionList> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const ref = await this.access.loadVersion(trx, userId, documentId, 'readContent', versionNo);
      const rows = await this.content.listRenditions(trx, ref.versionId);
      return {
        items: rows.map((r) => ({
          id: r.id,
          versionNo: ref.versionNo,
          kind: r.kind,
          pageNo: r.pageNo,
          contentType: r.contentType,
          size: r.sizeBytes,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  private async ranged(
    blob: StoredBlobRef,
    contentType: string,
    filename: string,
    rangeHeader: string | undefined,
    ifRange: string | undefined,
  ): Promise<RangedContent> {
    const etag = `"${blob.sha256}"`;
    const size = blob.sizeBytes;
    // If-Range (RFC 9110 §13.1.5): a range only applies to the representation the client already has.
    const range = ifRange === undefined || ifRange.trim() === etag ? parseRange(rangeHeader, size) : undefined;
    const base = { contentType, size, etag, filename };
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

  private async stream(blob: StoredBlobRef): Promise<StreamedContent> {
    const res = await this.store.get({ bucket: blob.bucket, key: blob.key as TenantKey });
    return {
      body: res.body,
      contentType: blob.contentType,
      contentLength: res.contentLength,
      etag: `"${blob.sha256}"`,
    };
  }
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
