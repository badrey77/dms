import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  BlobNotFoundError,
  InvalidRangeError,
  MAX_PARTS,
  MIN_PART_SIZE,
  MultipartError,
  type BlobBody,
  type BlobHead,
  type BlobLocation,
  type BlobStore,
  type CompletedPart,
  type CopyOptions,
  type ListedBlob,
  type EncryptionResolver,
  type GetOptions,
  type GetResult,
  type MultipartInit,
  type PresignedRequest,
  type PresignGetOptions,
  type PresignPutOptions,
  type PutOptions,
  type PutResult,
  type ServerSideEncryption,
  type UploadedPart,
} from './blob-store.js';
import { readAll, sha256Hex, toReadable } from './hashing.js';
import { InvalidKeyError, parseTenantKey, type TenantKey } from './keys.js';

interface StoredObject {
  data: Buffer;
  contentType: string | undefined;
  metadata: Record<string, string>;
  etag: string;
  lastModified: Date;
  encryption: ServerSideEncryption | undefined;
}

interface PendingMultipart {
  bucket: string;
  key: string;
  contentType: string | undefined;
  parts: Map<number, { data: Buffer; etag: string }>;
}

interface PresignedGrant {
  method: 'GET' | 'PUT';
  bucket: string;
  key: string;
  expiresAt: number;
  contentType?: string;
  responseContentDisposition?: string;
  responseContentType?: string;
  multipart?: { uploadId: string; partNumber: number };
}

export interface PresignedResponse {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface MemoryBlobStoreOptions {
  encryption?: EncryptionResolver;
  /** Clock for presign expiry (tests). */
  now?: () => number;
}

const md5 = (data: Uint8Array): string => `"${createHash('md5').update(data).digest('hex')}"`;

/**
 * In-memory `BlobStore` for unit tests and API tests without MinIO. Passes the same
 * `blobStoreContract` suite as the S3 adapter. Presigned URLs are `memory://` URLs that can be
 * "sent" with `executePresigned` (the test stand-in for a browser PUT/GET).
 */
export class MemoryBlobStore implements BlobStore {
  private readonly objects = new Map<string, StoredObject>();
  private readonly multiparts = new Map<string, PendingMultipart>();
  private readonly grants = new Map<string, PresignedGrant>();
  private readonly now: () => number;

  constructor(private readonly options: MemoryBlobStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  private static id(bucket: string, key: string): string {
    return `${bucket}\u0000${key}`;
  }

  private check(loc: BlobLocation): string {
    if (!loc.bucket) throw new Error('bucket is required');
    parseTenantKey(loc.key);
    return MemoryBlobStore.id(loc.bucket, loc.key);
  }

  private encryptionFor(key: string): ServerSideEncryption | undefined {
    return this.options.encryption?.(parseTenantKey(key).tenantId);
  }

  private require(loc: BlobLocation): StoredObject {
    const obj = this.objects.get(this.check(loc));
    if (!obj) throw new BlobNotFoundError(loc);
    return obj;
  }

  private static headOf(obj: StoredObject): BlobHead {
    return {
      size: obj.data.length,
      contentType: obj.contentType,
      etag: obj.etag,
      lastModified: obj.lastModified,
      metadata: { ...obj.metadata },
    };
  }

  async put(loc: BlobLocation, body: BlobBody, options: PutOptions = {}): Promise<PutResult> {
    const id = this.check(loc);
    const data = await readAll(toReadable(body));
    if (options.contentLength !== undefined && options.contentLength !== data.length) {
      throw new Error(`content length mismatch: declared ${options.contentLength}, got ${data.length}`);
    }
    const etag = md5(data);
    this.objects.set(id, {
      data,
      contentType: options.contentType,
      metadata: { ...(options.metadata ?? {}) },
      etag,
      lastModified: new Date(this.now()),
      encryption: this.encryptionFor(loc.key),
    });
    return { sha256: sha256Hex(data), size: data.length, etag };
  }

  async get(loc: BlobLocation, options: GetOptions = {}): Promise<GetResult> {
    const obj = this.require(loc);
    const head = MemoryBlobStore.headOf(obj);
    if (!options.range) {
      return { ...head, body: Readable.from([obj.data]), contentLength: obj.data.length };
    }
    const { start } = options.range;
    if (start < 0 || start >= obj.data.length || (options.range.end !== undefined && options.range.end < start)) {
      throw new InvalidRangeError(`range ${start}-${options.range.end ?? ''} not satisfiable for size ${obj.data.length}`);
    }
    const end = Math.min(options.range.end ?? obj.data.length - 1, obj.data.length - 1);
    const slice = obj.data.subarray(start, end + 1);
    return { ...head, body: Readable.from([slice]), contentLength: slice.length, range: { start, end } };
  }

  async head(loc: BlobLocation): Promise<BlobHead | null> {
    const obj = this.objects.get(this.check(loc));
    return obj ? MemoryBlobStore.headOf(obj) : null;
  }

  async copy(source: BlobLocation, target: BlobLocation, options: CopyOptions = {}): Promise<void> {
    const src = this.require(source);
    const replace = options.contentType !== undefined || options.metadata !== undefined;
    this.objects.set(this.check(target), {
      data: src.data,
      contentType: replace ? options.contentType : src.contentType,
      metadata: replace ? { ...(options.metadata ?? {}) } : { ...src.metadata },
      etag: src.etag,
      lastModified: new Date(this.now()),
      encryption: this.encryptionFor(target.key),
    });
  }

  async delete(loc: BlobLocation): Promise<void> {
    this.objects.delete(this.check(loc));
  }

  async list(bucket: string, prefix: string, options: { limit?: number } = {}): Promise<ListedBlob[]> {
    parseTenantKey(`${prefix}x`);
    if (!prefix.endsWith('/')) throw new InvalidKeyError('list prefix must end with "/"');
    const head = `${bucket}\u0000${prefix}`;
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(head))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, options.limit ?? 1000)
      .map(([k, o]) => ({ key: k.slice(bucket.length + 1) as TenantKey, size: o.data.length, lastModified: o.lastModified }));
  }

  private grant(g: PresignedGrant, query: Record<string, string>): PresignedRequest {
    const token = randomUUID();
    this.grants.set(token, g);
    const qs = new URLSearchParams({ ...query, token }).toString();
    const headers: Record<string, string> = {};
    if (g.contentType) headers['content-type'] = g.contentType;
    return {
      method: g.method,
      url: `memory://${g.bucket}/${g.key}?${qs}`,
      headers,
      expiresAt: new Date(g.expiresAt),
    };
  }

  async presignGet(loc: BlobLocation, options: PresignGetOptions): Promise<PresignedRequest> {
    this.check(loc);
    return this.grant(
      {
        method: 'GET',
        bucket: loc.bucket,
        key: loc.key,
        expiresAt: this.now() + options.expiresInSeconds * 1000,
        ...(options.responseContentDisposition && { responseContentDisposition: options.responseContentDisposition }),
        ...(options.responseContentType && { responseContentType: options.responseContentType }),
      },
      {},
    );
  }

  async presignPut(loc: BlobLocation, options: PresignPutOptions): Promise<PresignedRequest> {
    this.check(loc);
    return this.grant(
      {
        method: 'PUT',
        bucket: loc.bucket,
        key: loc.key,
        expiresAt: this.now() + options.expiresInSeconds * 1000,
        ...(options.contentType && { contentType: options.contentType }),
      },
      {},
    );
  }

  async createMultipart(loc: BlobLocation, options: { contentType?: string } = {}): Promise<MultipartInit> {
    this.check(loc);
    const uploadId = randomUUID();
    this.multiparts.set(uploadId, { bucket: loc.bucket, key: loc.key, contentType: options.contentType, parts: new Map() });
    return { uploadId };
  }

  private requireMultipart(loc: BlobLocation, uploadId: string): PendingMultipart {
    this.check(loc);
    const mp = this.multiparts.get(uploadId);
    if (!mp || mp.bucket !== loc.bucket || mp.key !== loc.key) throw new MultipartError(`no such upload: ${uploadId}`);
    return mp;
  }

  private static checkPartNumber(partNumber: number): void {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
      throw new MultipartError(`invalid part number ${partNumber}`);
    }
  }

  async presignUploadPart(
    loc: BlobLocation,
    uploadId: string,
    partNumber: number,
    options: { expiresInSeconds: number },
  ): Promise<PresignedRequest> {
    this.requireMultipart(loc, uploadId);
    MemoryBlobStore.checkPartNumber(partNumber);
    return this.grant(
      {
        method: 'PUT',
        bucket: loc.bucket,
        key: loc.key,
        expiresAt: this.now() + options.expiresInSeconds * 1000,
        multipart: { uploadId, partNumber },
      },
      { uploadId, partNumber: String(partNumber) },
    );
  }

  async uploadPart(loc: BlobLocation, uploadId: string, partNumber: number, body: Uint8Array): Promise<CompletedPart> {
    const mp = this.requireMultipart(loc, uploadId);
    MemoryBlobStore.checkPartNumber(partNumber);
    const data = Buffer.from(body);
    const etag = md5(data);
    mp.parts.set(partNumber, { data, etag });
    return { partNumber, etag };
  }

  async listParts(loc: BlobLocation, uploadId: string): Promise<UploadedPart[]> {
    const mp = this.requireMultipart(loc, uploadId);
    return [...mp.parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([partNumber, p]) => ({ partNumber, etag: p.etag, size: p.data.length }));
  }

  async completeMultipart(loc: BlobLocation, uploadId: string, parts: CompletedPart[]): Promise<{ etag: string }> {
    const mp = this.requireMultipart(loc, uploadId);
    if (parts.length === 0) throw new MultipartError('no parts given');
    const buffers: Buffer[] = [];
    let previous = 0;
    parts.forEach((p, i) => {
      if (p.partNumber <= previous) throw new MultipartError('parts must be in ascending order');
      previous = p.partNumber;
      const stored = mp.parts.get(p.partNumber);
      if (!stored || stored.etag !== p.etag) throw new MultipartError(`invalid part ${p.partNumber}`);
      if (i < parts.length - 1 && stored.data.length < MIN_PART_SIZE) {
        throw new MultipartError(`part ${p.partNumber} smaller than ${MIN_PART_SIZE} bytes`);
      }
      buffers.push(stored.data);
    });
    const data = Buffer.concat(buffers);
    const etag = `"${createHash('md5')
      .update(Buffer.concat(parts.map((p) => Buffer.from(p.etag.replaceAll('"', ''), 'hex'))))
      .digest('hex')}-${parts.length}"`;
    this.objects.set(MemoryBlobStore.id(loc.bucket, loc.key), {
      data,
      contentType: mp.contentType,
      metadata: {},
      etag,
      lastModified: new Date(this.now()),
      encryption: this.encryptionFor(loc.key),
    });
    this.multiparts.delete(uploadId);
    return { etag };
  }

  async abortMultipart(loc: BlobLocation, uploadId: string): Promise<void> {
    this.check(loc);
    this.multiparts.delete(uploadId);
  }

  // ---- test helpers -------------------------------------------------------------------------

  /** Performs a presigned request as a browser would. Mirrors S3 status codes. */
  async executePresigned(
    request: { method: string; url: string; headers?: Record<string, string> },
    body?: Uint8Array,
  ): Promise<PresignedResponse> {
    const url = new URL(request.url);
    const g = this.grants.get(url.searchParams.get('token') ?? '');
    if (!g || g.method !== request.method) return { status: 403, headers: {} };
    if (this.now() > g.expiresAt) return { status: 403, headers: {} };
    const loc = { bucket: g.bucket, key: g.key } as BlobLocation;
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (g.method === 'GET') {
      const obj = this.objects.get(MemoryBlobStore.id(g.bucket, g.key));
      if (!obj) return { status: 404, headers: {} };
      const out: Record<string, string> = { etag: obj.etag };
      const ct = g.responseContentType ?? obj.contentType;
      if (ct) out['content-type'] = ct;
      if (g.responseContentDisposition) out['content-disposition'] = g.responseContentDisposition;
      return { status: 200, headers: out, body: obj.data };
    }
    if (g.contentType && headers['content-type'] !== g.contentType) return { status: 403, headers: {} };
    const data = Buffer.from(body ?? new Uint8Array());
    if (g.multipart) {
      try {
        const part = await this.uploadPart(loc, g.multipart.uploadId, g.multipart.partNumber, data);
        return { status: 200, headers: { etag: part.etag } };
      } catch {
        return { status: 404, headers: {} };
      }
    }
    const res = await this.put(loc, data, g.contentType ? { contentType: g.contentType } : {});
    return { status: 200, headers: { etag: res.etag } };
  }

  /** Encryption recorded for an object (adapter-specific assertion helper). */
  encryptionOf(loc: BlobLocation): ServerSideEncryption | undefined {
    return this.require(loc).encryption;
  }

  /** All keys in a bucket (the S3 app user cannot list; tests can). */
  keys(bucket: string): string[] {
    const prefix = `${bucket}\u0000`;
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
}
