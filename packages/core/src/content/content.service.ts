import { Injectable } from '@nestjs/common';
import { newId, type RenditionKind } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';

export interface BlobRecord {
  sha256: string;
  volumeId: string;
  storageKey: string;
  sizeBytes: number;
  mime: string;
  scanStatus: 'clean' | 'not_scanned';
  scanEngineVersion: string | null;
}

export interface NewRendition {
  versionId: string;
  pageNo: number | null;
  kind: RenditionKind;
  blobSha256: string;
  paramsHash: string;
  producedBy: string;
  producedByVersion: string;
  contentType: string;
  sizeBytes: number;
  widthPx?: number | null;
  heightPx?: number | null;
}

export interface RenditionRecord extends NewRendition {
  id: string;
  createdAt: Date;
}

export interface PageRecord {
  pageNo: number;
  widthPt: number;
  heightPt: number;
  imageBlobSha256: string | null;
  textBlobSha256: string | null;
}

/**
 * Content context data access (T1.20): blobs, pages, renditions. Every method takes the caller's tenant
 * transaction (RLS scopes it) and is idempotent, so pipeline stages can replay safely:
 * - `file_blob` is content-addressed per tenant: inserting an existing sha256 is a no-op (D-14);
 * - pages are unique per (version, page_no), renditions per (version, kind, page_no, params_hash) (D-15).
 * Cross-context readers (search indexer, CORE) go through this service, never the tables (§3.3).
 */
@Injectable()
export class ContentService {
  async findBlob(trx: Tx, sha256: string): Promise<BlobRecord | undefined> {
    const r = await trx
      .selectFrom('file_blob')
      .selectAll()
      .where('sha256', '=', sha256)
      .executeTakeFirst();
    return r && toBlob(r);
  }

  /** Inserts the blob row unless the tenant already has it; returns the stored row (first writer wins). */
  async registerBlob(trx: Tx, tenantId: string, blob: BlobRecord): Promise<BlobRecord> {
    await trx
      .insertInto('file_blob')
      .values({
        tenant_id: tenantId,
        sha256: blob.sha256,
        volume_id: blob.volumeId,
        storage_key: blob.storageKey,
        size_bytes: blob.sizeBytes,
        mime: blob.mime,
        scan_status: blob.scanStatus,
        scan_engine_version: blob.scanEngineVersion,
        scanned_at: blob.scanStatus === 'clean' ? new Date() : null,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'sha256']).doNothing())
      .execute();
    const stored = await this.findBlob(trx, blob.sha256);
    if (!stored) throw new Error(`file_blob ${blob.sha256} vanished`);
    return stored;
  }

  /** Records a fresh scan verdict on an existing blob (rescan under a newer signature DB). */
  async markScanned(trx: Tx, sha256: string, engineVersion: string): Promise<void> {
    await trx
      .updateTable('file_blob')
      .set({ scan_status: 'clean', scan_engine_version: engineVersion, scanned_at: new Date() })
      .where('sha256', '=', sha256)
      .execute();
  }

  async upsertPages(
    trx: Tx,
    tenantId: string,
    versionId: string,
    pages: { pageNo: number; widthPt: number; heightPt: number }[],
  ): Promise<void> {
    if (pages.length === 0) return;
    await trx
      .insertInto('page')
      .values(
        pages.map((p) => ({
          tenant_id: tenantId,
          version_id: versionId,
          page_no: p.pageNo,
          width_pt: p.widthPt,
          height_pt: p.heightPt,
        })),
      )
      .onConflict((oc) => oc.columns(['tenant_id', 'version_id', 'page_no']).doNothing())
      .execute();
  }

  async setPageImage(trx: Tx, versionId: string, pageNo: number, sha256: string): Promise<void> {
    await trx
      .updateTable('page')
      .set({ image_blob_sha256: sha256 })
      .where('version_id', '=', versionId)
      .where('page_no', '=', pageNo)
      .where('image_blob_sha256', 'is', null)
      .execute();
  }

  async pages(trx: Tx, versionId: string): Promise<PageRecord[]> {
    const rows = await trx
      .selectFrom('page')
      .selectAll()
      .where('version_id', '=', versionId)
      .orderBy('page_no')
      .execute();
    return rows.map((r) => ({
      pageNo: r.page_no,
      widthPt: r.width_pt,
      heightPt: r.height_pt,
      imageBlobSha256: r.image_blob_sha256,
      textBlobSha256: r.text_blob_sha256,
    }));
  }

  async pageCount(trx: Tx, versionId: string): Promise<number> {
    const r = await trx
      .selectFrom('page')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('version_id', '=', versionId)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** Inserts a rendition unless an identical one exists; returns true when this call created it. */
  async addRendition(trx: Tx, tenantId: string, r: NewRendition): Promise<boolean> {
    const res = await sql<{ id: string }>`
      insert into rendition (tenant_id, id, version_id, page_no, kind, blob_sha256, params_hash, produced_by,
                             produced_by_version, content_type, size_bytes, width_px, height_px)
      values (${tenantId}, ${newId()}, ${r.versionId}, ${r.pageNo}, ${r.kind}, ${r.blobSha256}, ${r.paramsHash},
              ${r.producedBy}, ${r.producedByVersion}, ${r.contentType}, ${r.sizeBytes}, ${r.widthPx ?? null}, ${r.heightPx ?? null})
      on conflict (tenant_id, version_id, kind, coalesce(page_no, 0), params_hash) do nothing
      returning id`.execute(trx);
    return res.rows.length === 1;
  }

  async findRendition(
    trx: Tx,
    versionId: string,
    kind: RenditionKind,
    pageNo: number | null,
    paramsHash: string,
  ): Promise<RenditionRecord | undefined> {
    let q = trx
      .selectFrom('rendition')
      .selectAll()
      .where('version_id', '=', versionId)
      .where('kind', '=', kind)
      .where('params_hash', '=', paramsHash);
    q = pageNo === null ? q.where('page_no', 'is', null) : q.where('page_no', '=', pageNo);
    const r = await q.executeTakeFirst();
    return r && toRendition(r);
  }

  async listRenditions(trx: Tx, versionId: string): Promise<RenditionRecord[]> {
    const rows = await trx
      .selectFrom('rendition')
      .selectAll()
      .where('version_id', '=', versionId)
      .orderBy('kind')
      .orderBy(sql`coalesce(page_no, 0)`)
      .orderBy('created_at')
      .execute();
    return rows.map(toRendition);
  }
}

function toBlob(r: {
  sha256: string;
  volume_id: string;
  storage_key: string;
  size_bytes: string | number | bigint;
  mime: string;
  scan_status: string;
  scan_engine_version: string | null;
}): BlobRecord {
  return {
    sha256: r.sha256,
    volumeId: r.volume_id,
    storageKey: r.storage_key,
    sizeBytes: Number(r.size_bytes),
    mime: r.mime,
    scanStatus: r.scan_status as BlobRecord['scanStatus'],
    scanEngineVersion: r.scan_engine_version,
  };
}

function toRendition(r: {
  id: string;
  version_id: string;
  page_no: number | null;
  kind: string;
  blob_sha256: string;
  params_hash: string;
  produced_by: string;
  produced_by_version: string;
  content_type: string;
  size_bytes: string | number | bigint;
  width_px: number | null;
  height_px: number | null;
  created_at: Date;
}): RenditionRecord {
  return {
    id: r.id,
    versionId: r.version_id,
    pageNo: r.page_no,
    kind: r.kind as RenditionKind,
    blobSha256: r.blob_sha256,
    paramsHash: r.params_hash,
    producedBy: r.produced_by,
    producedByVersion: r.produced_by_version,
    contentType: r.content_type,
    sizeBytes: Number(r.size_bytes),
    widthPx: r.width_px,
    heightPx: r.height_px,
    createdAt: r.created_at,
  };
}
