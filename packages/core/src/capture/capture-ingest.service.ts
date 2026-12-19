import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DEFAULT_SEPARATOR_BARCODE, newId, type CaptureSourceConfig, type IngestSource } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { tenantKeys, type BlobStore } from '@dms/storage';
import { BLOB_STORE } from '../content/tokens.js';
import { IMAGING_PORT, type ImagingPort } from '../content/imaging.client.js';
import { UploadsService } from '../content/uploads.service.js';
import { VolumeRegistry } from '../content/volume-registry.js';
import { DatabaseService } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { IngestService } from './ingest.service.js';
import { baseName, mimeOfFilename } from './mime.js';
import { isSeparator, splitPdfAt } from './separators.js';

/** A capture source as the poller uses it. `config` is the stored, validated configuration. */
export interface CaptureSourceRow {
  id: string;
  tenantId: string;
  name: string;
  kind: CaptureSourceConfig['kind'];
  config: CaptureSourceConfig;
  secretRef: string | null;
  targetFolderId: string;
  runAsUserId: string;
  pollSeconds: number;
}

export interface CapturedFile {
  filename: string;
  data: Uint8Array;
  /** Identity of this file for "never ingest twice": path + size + mtime, or a content hash. */
  itemKey: string;
}

export interface CapturedEmail {
  messageId: string;
  subject: string;
  /** The whole message (`.eml`), stored as the e-mail document. */
  eml: Uint8Array;
  attachments: { filename: string; contentType: string; data: Uint8Array }[];
}

export type CaptureOutcome = { status: 'ingested'; jobIds: string[] } | { status: 'skipped'; reason: 'seen' };

/**
 * What a capture source does with what it found (T10.21, T10.22): idempotent through `capture_seen`, rights of the
 * source's run-as user checked on the target folder, quotas enforced by the normal upload path. The caller (an adapter)
 * moves or marks the original once this returns.
 */
@Injectable()
export class CaptureIngestService {
  constructor(
    private readonly database: DatabaseService,
    private readonly uploads: UploadsService,
    private readonly ingest: IngestService,
    private readonly volumes: VolumeRegistry,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(IMAGING_PORT) private readonly imaging: ImagingPort,
  ) {}

  /** A scanned or dropped file: split at separator sheets when it is a PDF (and the source has a separator marker), then one job per document. */
  async ingestFile(src: CaptureSourceRow, file: CapturedFile): Promise<CaptureOutcome> {
    const ctx = { tenantId: src.tenantId, userId: src.runAsUserId };
    if (await this.database.db.tx(ctx, (trx) => this.seen(trx, src, file.itemKey))) return { status: 'skipped', reason: 'seen' };
    const parts = await this.partsOf(src, file);
    return this.database.db.tx(ctx, async (trx) => {
      if (!(await this.claim(trx, src, file.itemKey))) return { status: 'skipped', reason: 'seen' } as const;
      const jobIds: string[] = [];
      for (const part of parts) {
        const uploadId = await this.uploads.stageFor(trx, src.tenantId, src.runAsUserId, { filename: part.filename, contentType: mimeOfFilename(part.filename), data: part.data });
        const { job } = await this.ingest.createJob(trx, {
          userId: src.runAsUserId,
          source: 'scan' satisfies IngestSource,
          uploadIds: [uploadId],
          target: { kind: 'folder', folderId: src.targetFolderId },
          rightsChecked: true, // checked when the source was saved; there is no request principal in the poller
        });
        jobIds.push(job.id);
      }
      await this.setJob(trx, src, file.itemKey, jobIds[0] ?? null);
      return { status: 'ingested', jobIds } as const;
    });
  }

  /** An e-mail: the `.eml` is one document (its body is rendered to PDF by `normalize`), each attachment another, linked `attachment_of`. */
  async ingestEmail(src: CaptureSourceRow, mail: CapturedEmail): Promise<CaptureOutcome> {
    const ctx = { tenantId: src.tenantId, userId: src.runAsUserId };
    const itemKey = `msg:${mail.messageId}`;
    return this.database.db.tx(ctx, async (trx) => {
      if (!(await this.claim(trx, src, itemKey))) return { status: 'skipped', reason: 'seen' } as const;
      const emlName = `${safeName(mail.subject || 'message')}.eml`;
      const emlUpload = await this.uploads.stageFor(trx, src.tenantId, src.runAsUserId, { filename: emlName, contentType: 'message/rfc822', data: mail.eml });
      const { job: parent } = await this.ingest.createJob(trx, {
        userId: src.runAsUserId,
        source: 'email',
        uploadIds: [emlUpload],
        target: { kind: 'folder', folderId: src.targetFolderId },
        rightsChecked: true, // checked when the source was saved; there is no request principal in the poller
      });
      const jobIds = [parent.id];
      const used = new Set<string>([emlName.toLowerCase()]);
      for (const att of mail.attachments) {
        if (att.data.byteLength === 0) continue;
        const filename = uniqueName(baseName(att.filename), used);
        const uploadId = await this.uploads.stageFor(trx, src.tenantId, src.runAsUserId, { filename, contentType: att.contentType || mimeOfFilename(filename), data: att.data });
        const { job } = await this.ingest.createJob(trx, {
          userId: src.runAsUserId,
          source: 'email',
          uploadIds: [uploadId],
          target: { kind: 'folder', folderId: src.targetFolderId },
          rightsChecked: true,
          link: { jobId: parent.id, type: 'attachment_of' },
        });
        jobIds.push(job.id);
      }
      await this.setJob(trx, src, itemKey, parent.id);
      return { status: 'ingested', jobIds } as const;
    });
  }

  /** Separator split for PDFs: the decoded barcodes come from the sidecar, which reads a temporary copy under the tenant's staging prefix. */
  private async partsOf(src: CaptureSourceRow, file: CapturedFile): Promise<{ filename: string; data: Uint8Array }[]> {
    const whole = [{ filename: file.filename, data: file.data }];
    const config = src.config;
    if (config.kind !== 'directory' && config.kind !== 's3_prefix') return whole;
    if (!file.filename.toLowerCase().endsWith('.pdf') || file.data.byteLength === 0) return whole;
    const marker = config.separatorBarcode ?? DEFAULT_SEPARATOR_BARCODE;
    const pages = await this.separatorPages(src, file.data, marker);
    if (pages.size === 0) return whole;
    const docs = await splitPdfAt(file.data, pages);
    if (docs.length === 0) throw new AppError('VALIDATION_FAILED', `${file.filename}: every page is a separator sheet`);
    const stem = file.filename.replace(/\.pdf$/i, '');
    return docs.map((data, i) => ({ filename: `${stem}-${i + 1}.pdf`, data }));
  }

  private async separatorPages(src: CaptureSourceRow, data: Uint8Array, marker: string): Promise<Set<number>> {
    const { staging } = await this.database.db.tx({ tenantId: src.tenantId }, async (trx) => ({ staging: await this.volumes.forRole(trx, 'staging') }));
    const keys = tenantKeys(src.tenantId, staging.prefix ? { volumePrefix: staging.prefix } : {});
    const loc = { bucket: staging.bucket, key: keys.path('capture-tmp', randomUUID()) };
    await this.store.put(loc, data, { contentType: 'application/pdf', contentLength: data.byteLength });
    try {
      const res = await this.imaging.barcodes({ source: { bucket: loc.bucket, key: loc.key } });
      return new Set(res.pages.filter((p) => p.barcodes.some((b) => isSeparator(b.text, marker))).map((p) => p.pageNo));
    } finally {
      await this.store.delete(loc).catch(() => undefined);
    }
  }

  private async seen(trx: Tx, src: CaptureSourceRow, key: string): Promise<boolean> {
    const r = await trx.selectFrom('capture_seen').select('id').where('source_id', '=', src.id).where('item_key', '=', key).executeTakeFirst();
    return r !== undefined;
  }

  /** Takes the item for this poll: false when another poll (or replica) already did. A concurrent claim waits for the first transaction. */
  private async claim(trx: Tx, src: CaptureSourceRow, key: string): Promise<boolean> {
    const r = await sql<{ id: string }>`insert into capture_seen (tenant_id, id, source_id, item_key)
              values (${src.tenantId}, ${newId()}, ${src.id}, ${key})
              on conflict (tenant_id, source_id, item_key) do nothing
              returning id`.execute(trx);
    return r.rows.length > 0;
  }

  private async setJob(trx: Tx, src: CaptureSourceRow, key: string, jobId: string | null): Promise<void> {
    await sql`update capture_seen set job_id = ${jobId} where source_id = ${src.id} and item_key = ${key}`.execute(trx);
  }
}

function safeName(s: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').trim();
  return (clean || 'message').slice(0, 120);
}

function uniqueName(name: string, used: Set<string>): string {
  let candidate = name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${stem} (${i})${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}
