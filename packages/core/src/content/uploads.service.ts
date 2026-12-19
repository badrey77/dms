import { assertStorageQuota } from '../tenancy/quota-check.js';
import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import {
  MULTIPART_PART_BYTES,
  SINGLE_PUT_MAX_BYTES,
  newId,
  type CompleteUploadRequest,
  type CreateUploadRequest,
  type CreateUploadResponse,
  type PresignedPart,
  type Upload,
  type UploadTarget,
} from '@dms/contracts';
import type { Tx } from '@dms/db';
import { BlobNotFoundError, type BlobStore, type BlobLocation, type TenantKey } from '@dms/storage';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { PIPE_AUDIT_PORT, type PipeAuditPort } from './ports.js';
import { stableJson } from './renditions.js';
import { BLOB_STORE } from './tokens.js';
import { VolumeRegistry } from './volume-registry.js';

type UploadRow = {
  id: string;
  created_by: string;
  request_hash: string | null;
  filename: string;
  size_bytes: string | number | bigint;
  content_type: string;
  status: string;
  kind: string;
  multipart_upload_id: string | null;
  part_size: number | null;
  staging_volume_id: string;
  staging_key: string;
  created_at: Date;
  expires_at: Date;
};

export function requestHash(body: unknown): string {
  return createHash('sha256').update(stableJson(body)).digest('hex');
}

/**
 * Uploads (T1.21, D-13). The API only presigns and checks sizes: bytes go straight to the staging volume, and
 * hashing, sniffing, AV and promotion happen in the `scan` stage. Only the creator can see or use an upload.
 */
@Injectable()
export class UploadsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly volumes: VolumeRegistry,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** `POST /uploads`. Replaying the Idempotency-Key returns the same upload with fresh URLs. */
  async create(input: CreateUploadRequest, idempotencyKey: string): Promise<CreateUploadResponse> {
    const user = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    const hash = requestHash(input);
    return this.db.tx(async (trx) => {
      const existing = await uploadQuery(trx)
        .where('created_by', '=', user)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (existing) {
        if (existing.request_hash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED');
        const vol = await this.volumes.byId(trx, existing.staging_volume_id);
        return {
          ...toUpload(existing),
          target: await this.target(existing, input.contentType, vol.bucket),
        };
      }
      await this.assertSizeAllowed(trx, input.size);
      const staging = await this.volumes.forRole(trx, 'staging');
      const id = newId();
      const key = this.volumes.keys(staging, tenantId).staging(id);
      const multipart = input.size > SINGLE_PUT_MAX_BYTES;
      const multipartId = multipart
        ? (
            await this.store.createMultipart(
              { bucket: staging.bucket, key },
              { contentType: input.contentType },
            )
          ).uploadId
        : null;
      const expiresAt = new Date(Date.now() + this.env.UPLOAD_EXPIRY_HOURS * 3600_000);
      const row = await trx
        .insertInto('upload')
        .values({
          tenant_id: tenantId,
          id,
          created_by: user,
          idempotency_key: idempotencyKey,
          request_hash: hash,
          filename: input.filename,
          size_bytes: input.size,
          content_type: input.contentType,
          client_sha256: input.sha256 ?? null,
          kind: multipart ? 'multipart' : 'single',
          multipart_upload_id: multipartId,
          part_size: multipart ? MULTIPART_PART_BYTES : null,
          staging_volume_id: staging.id,
          staging_key: key,
          expires_at: expiresAt,
        })
        .returning(UPLOAD_COLUMNS)
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        action: 'upload.created',
        actorId: user,
        resourceType: 'upload',
        resourceId: id,
        details: {
          filename: input.filename,
          size: input.size,
          contentType: input.contentType,
          kind: row.kind,
        },
      });
      return {
        ...toUpload(row),
        target: await this.target(row, input.contentType, staging.bucket),
      };
    });
  }

  /** `POST /uploads/{id}/complete`: HEAD size check only (D-13). Idempotent once uploaded. */
  async complete(id: string, body: CompleteUploadRequest): Promise<Upload> {
    const user = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const row = await this.ownUpload(trx, id, user, true);
      if (row.status === 'uploaded') return toUpload(row);
      if (row.status === 'consumed') throw new AppError('UPLOAD_ALREADY_CONSUMED');
      if (row.status === 'expired' || row.expires_at.getTime() < Date.now())
        throw new AppError('UPLOAD_EXPIRED');
      const staging = await this.volumes.byId(trx, row.staging_volume_id);
      const loc: BlobLocation = { bucket: staging.bucket, key: row.staging_key as TenantKey };
      if (row.kind === 'multipart') {
        if (!body.parts?.length)
          throw new AppError('VALIDATION_FAILED', 'parts are required for a multipart upload');
        const sorted = [...body.parts].sort((a, b) => a.partNumber - b.partNumber);
        try {
          await this.store.completeMultipart(loc, row.multipart_upload_id!, sorted);
        } catch (e) {
          if (e instanceof BlobNotFoundError || (e as Error).name === 'MultipartError') {
            throw new AppError('UPLOAD_NOT_COMPLETE', (e as Error).message);
          }
          throw e;
        }
      } else if (body.parts) {
        throw new AppError('VALIDATION_FAILED', 'parts are only allowed for multipart uploads');
      }
      const head = await this.store.head(loc);
      if (!head) throw new AppError('UPLOAD_NOT_COMPLETE', 'Nothing was uploaded yet');
      if (head.size !== Number(row.size_bytes)) {
        throw new AppError(
          'UPLOAD_SIZE_MISMATCH',
          `declared ${row.size_bytes} bytes, received ${head.size}`,
        );
      }
      const updated = await trx
        .updateTable('upload')
        .set({ status: 'uploaded', uploaded_at: new Date() })
        .where('id', '=', id)
        .returning(UPLOAD_COLUMNS)
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        action: 'upload.completed',
        actorId: user,
        resourceType: 'upload',
        resourceId: id,
        details: { size: head.size },
      });
      return toUpload(updated);
    });
  }

  /** `GET /uploads/{id}`: creator only, others get 404. */
  async get(id: string): Promise<Upload> {
    const user = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => toUpload(await this.ownUpload(trx, id, user, false)));
  }

  /**
   * Direct multipart `POST /ingest` (< 20 MB, D-13): the API writes the file to staging and creates an
   * `uploaded` upload row. Runs in the caller's transaction; the object is written first.
   */
  async createDirect(
    trx: Tx,
    file: { filename: string; contentType: string; data: Uint8Array },
  ): Promise<string> {
    return this.stageFor(trx, this.ctx.requireTenant().id, this.ctx.requirePrincipal().userId, file);
  }

  /**
   * Same as `createDirect` for callers without a request (bulk import, capture sources, e-mail): the tenant and the
   * user the upload belongs to are given. Runs in the caller's tenant transaction; the object is written first.
   */
  async stageFor(
    trx: Tx,
    tenantId: string,
    user: string,
    file: { filename: string; contentType: string; data: Uint8Array },
    opts: { skipQuota?: boolean } = {},
  ): Promise<string> {
    if (!opts.skipQuota) await this.assertSizeAllowed(trx, file.data.byteLength);
    const staging = await this.volumes.forRole(trx, 'staging');
    const id = newId();
    const key = this.volumes.keys(staging, tenantId).staging(id);
    await this.store.put({ bucket: staging.bucket, key }, file.data, {
      contentType: file.contentType,
      contentLength: file.data.byteLength,
    });
    await trx
      .insertInto('upload')
      .values({
        tenant_id: tenantId,
        id,
        created_by: user,
        filename: file.filename,
        size_bytes: file.data.byteLength,
        content_type: file.contentType,
        status: 'uploaded',
        kind: 'direct',
        staging_volume_id: staging.id,
        staging_key: key,
        expires_at: new Date(Date.now() + this.env.UPLOAD_EXPIRY_HOURS * 3600_000),
        uploaded_at: new Date(),
      })
      .execute();
    await this.audit.record(trx, {
      action: 'upload.created',
      actorId: user,
      resourceType: 'upload',
      resourceId: id,
      details: { filename: file.filename, size: file.data.byteLength, kind: 'direct' },
    });
    return id;
  }

  private async ownUpload(
    trx: Tx,
    id: string,
    user: string,
    forUpdate: boolean,
  ): Promise<UploadRow> {
    let q = uploadQuery(trx).where('id', '=', id).where('created_by', '=', user);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new AppError('NOT_FOUND', 'Upload not found');
    return row;
  }

  private async assertSizeAllowed(trx: Tx, size: number): Promise<void> {
    const limits = await trx
      .selectFrom('tenant_upload_limits')
      .select('max_file_bytes')
      .executeTakeFirst();
    const max = limits?.max_file_bytes == null ? undefined : Number(limits.max_file_bytes);
    if (max !== undefined && size > max)
      throw new AppError('FILE_TOO_LARGE', `The workspace limit is ${max} bytes per file`);
    // D-38 / T7.04: storage quota (the worker's scan stage repeats it with `assertStorageQuota`).
    await assertStorageQuota(trx, size);
  }

  private async target(row: UploadRow, contentType: string, bucket: string): Promise<UploadTarget> {
    const ttl = this.env.UPLOAD_URL_TTL_SECONDS;
    const loc: BlobLocation = { bucket, key: row.staging_key as TenantKey };
    if (row.kind === 'multipart') {
      const size = Number(row.size_bytes);
      const partSize = row.part_size ?? MULTIPART_PART_BYTES;
      const count = Math.ceil(size / partSize);
      const parts: PresignedPart[] = [];
      for (let n = 1; n <= count; n++) {
        const p = await this.store.presignUploadPart(loc, row.multipart_upload_id!, n, {
          expiresInSeconds: ttl,
        });
        parts.push({
          method: 'PUT',
          url: p.url,
          headers: p.headers,
          expiresAt: p.expiresAt.toISOString(),
          partNumber: n,
        });
      }
      return { kind: 'multipart', partSize, parts };
    }
    const p = await this.store.presignPut(loc, { expiresInSeconds: ttl, contentType });
    return {
      kind: 'single',
      request: {
        method: 'PUT',
        url: p.url,
        headers: p.headers,
        expiresAt: p.expiresAt.toISOString(),
      },
    };
  }
}

const UPLOAD_COLUMNS = [
  'id',
  'created_by',
  'request_hash',
  'filename',
  'size_bytes',
  'content_type',
  'status',
  'kind',
  'multipart_upload_id',
  'part_size',
  'staging_volume_id',
  'staging_key',
  'created_at',
  'expires_at',
] as const;

function uploadQuery(trx: Tx) {
  return trx.selectFrom('upload').select(UPLOAD_COLUMNS);
}

function toUpload(r: UploadRow): Upload {
  const expired = r.status === 'pending' && r.expires_at.getTime() < Date.now();
  return {
    id: r.id,
    status: (expired ? 'expired' : r.status) as Upload['status'],
    filename: r.filename,
    size: Number(r.size_bytes),
    contentType: r.content_type,
    createdAt: r.created_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
  };
}
