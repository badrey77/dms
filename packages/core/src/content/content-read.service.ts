import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import type { PagePreset, RenditionList } from '@dms/contracts';
import type { BlobStore, TenantKey } from '@dms/storage';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { ContentService } from './content.service.js';
import {
  PIPE_ACCESS_PORT,
  PIPE_AUDIT_PORT,
  type ContentVersionRef,
  type PipeAccessPort,
  type PipeAuditPort,
} from './ports.js';
import { RenditionService, type StoredBlobRef } from './rendition.service.js';
import { BLOB_STORE } from './tokens.js';

export interface StreamedContent {
  body: Readable;
  contentType: string;
  contentLength: number;
  /** Strong validator: the sha256 of the bytes (content-addressed, so it never changes). */
  etag: string;
}

/**
 * Content read API (T1.28). Every read loads the document through the access port (CORE
 * `DocumentAccessService`: 404 without READ_META, 403 without the right) inside the tenant transaction.
 * Page images are streamed through the API (`Cache-Control: private`); originals are handed out as a 60 s
 * presigned URL. Views and downloads are audited (view dedupe is the audit service's job, D-11).
 */
@Injectable()
export class ContentReadService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly content: ContentService,
    private readonly renditions: RenditionService,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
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
        await this.recordView(trx, userId, ref, { page: pageNo, size: preset });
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
      await this.audit.record(trx, {
        action: disposition === 'inline' ? 'document.viewed' : 'document.downloaded',
        actorId: userId,
        resourceType: 'document',
        resourceId: ref.documentId,
        documentId: ref.documentId,
        versionNo: ref.versionNo,
        details: { disposition, content: 'original' },
      });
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

  private async recordView(
    trx: Parameters<Parameters<TenantDb['tx']>[0]>[0],
    userId: string,
    ref: ContentVersionRef,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(trx, {
      action: 'document.viewed',
      actorId: userId,
      resourceType: 'document',
      resourceId: ref.documentId,
      documentId: ref.documentId,
      versionNo: ref.versionNo,
      details,
    });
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
