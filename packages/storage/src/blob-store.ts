import type { Readable } from 'node:stream';
import type { TenantKey } from './keys.js';

/** Where an object lives. Buckets are platform volumes (D-36); keys are always tenant-scoped. */
export interface BlobLocation {
  bucket: string;
  key: TenantKey;
}

/**
 * Server-side encryption to request explicitly. When an adapter has no resolver or the resolver
 * returns `undefined`, the bucket default applies (SSE-S3 in dev, D-36).
 */
export type ServerSideEncryption = { kind: 'sse-s3' } | { kind: 'sse-kms'; kmsKeyId: string };

/** Per-tenant encryption policy, e.g. `tenantId => ({kind:'sse-kms', kmsKeyId: `tenant-${tenantId}`})`. */
export type EncryptionResolver = (tenantId: string) => ServerSideEncryption | undefined;
/** Same, for a policy read from a database (cached by the caller): S3 stores accept it, the memory store does not. */
export type AsyncEncryptionResolver = (tenantId: string) => Promise<ServerSideEncryption | undefined>;

export type BlobBody = Readable | Uint8Array | string;

export interface PutOptions {
  contentType?: string;
  /** Known length; lets adapters skip buffering. Verified when given. */
  contentLength?: number;
  /** User metadata (`x-amz-meta-*`); keys lowercase ASCII. */
  metadata?: Record<string, string>;
}

export interface PutResult {
  /** Lowercase hex sha256 of the bytes written, computed while streaming. */
  sha256: string;
  size: number;
  etag: string;
}

export interface ByteRange {
  /** First byte, inclusive. */
  start: number;
  /** Last byte, inclusive; omitted = to the end. */
  end?: number;
}

export interface GetOptions {
  range?: ByteRange;
}

export interface BlobHead {
  /** Total object size in bytes. */
  size: number;
  contentType: string | undefined;
  etag: string;
  lastModified: Date | undefined;
  metadata: Record<string, string>;
}

export interface GetResult extends BlobHead {
  body: Readable;
  /** Bytes in `body` (equals `size` unless a range was requested). */
  contentLength: number;
  /** Present when a range was requested. */
  range?: { start: number; end: number };
}

export interface CopyOptions {
  /** Replace content type / metadata on the copy instead of copying them. */
  contentType?: string;
  metadata?: Record<string, string>;
}

export interface PresignGetOptions {
  expiresInSeconds: number;
  /** e.g. `attachment; filename="x.pdf"` (CONC §4 content reads). */
  responseContentDisposition?: string;
  responseContentType?: string;
}

export interface PresignPutOptions {
  expiresInSeconds: number;
  contentType?: string;
}

/** A presigned request: the client must send `headers` exactly as given. */
export interface PresignedRequest {
  method: 'GET' | 'PUT';
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface MultipartInit {
  uploadId: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface UploadedPart extends CompletedPart {
  size: number;
}

/**
 * Object storage port (T0.22). Only the S3 API is used by adapters (MinIO licensing note:
 * no MinIO SDK or admin API in application code).
 *
 * Semantics shared by all adapters (enforced by `blobStoreContract`):
 * - every key must be a `TenantKey` (runtime-checked too);
 * - `get`/`copy` of a missing object throw `BlobNotFoundError`; `head` returns `null`;
 * - `delete` is idempotent;
 * - multipart parts are 1..10000; all but the last must be >= 5 MiB (S3 rule).
 */
export interface BlobStore {
  put(loc: BlobLocation, body: BlobBody, options?: PutOptions): Promise<PutResult>;
  get(loc: BlobLocation, options?: GetOptions): Promise<GetResult>;
  head(loc: BlobLocation): Promise<BlobHead | null>;
  copy(source: BlobLocation, target: BlobLocation, options?: CopyOptions): Promise<void>;
  delete(loc: BlobLocation): Promise<void>;
  /**
   * Objects below a tenant prefix (`tenants/<id>/inbox/scanner1/`), in key order. Capture sources (T10.21) use it on the
   * inbox area of the staging volume only: the S3 policy grants `s3:ListBucket` for `tenants/*\/inbox/*` and nothing else.
   * `prefix` must be tenant-scoped and end with `/`.
   */
  list(bucket: string, prefix: string, options?: { limit?: number }): Promise<ListedBlob[]>;

  presignGet(loc: BlobLocation, options: PresignGetOptions): Promise<PresignedRequest>;
  presignPut(loc: BlobLocation, options: PresignPutOptions): Promise<PresignedRequest>;

  createMultipart(loc: BlobLocation, options?: { contentType?: string }): Promise<MultipartInit>;
  presignUploadPart(
    loc: BlobLocation,
    uploadId: string,
    partNumber: number,
    options: { expiresInSeconds: number },
  ): Promise<PresignedRequest>;
  /** Server-side part upload (connectors, tests). Clients use `presignUploadPart`. */
  uploadPart(loc: BlobLocation, uploadId: string, partNumber: number, body: Uint8Array): Promise<CompletedPart>;
  listParts(loc: BlobLocation, uploadId: string): Promise<UploadedPart[]>;
  completeMultipart(loc: BlobLocation, uploadId: string, parts: CompletedPart[]): Promise<{ etag: string }>;
  abortMultipart(loc: BlobLocation, uploadId: string): Promise<void>;
}

export interface ListedBlob {
  key: TenantKey;
  size: number;
  lastModified: Date | undefined;
}

export class BlobNotFoundError extends Error {
  override readonly name = 'BlobNotFoundError';
  constructor(readonly location: { bucket: string; key: string }) {
    super(`blob not found: ${location.bucket}/${location.key}`);
  }
}

export class InvalidRangeError extends Error {
  override readonly name = 'InvalidRangeError';
}

export class MultipartError extends Error {
  override readonly name = 'MultipartError';
}

export const MIN_PART_SIZE = 5 * 1024 * 1024;
export const MAX_PARTS = 10_000;
