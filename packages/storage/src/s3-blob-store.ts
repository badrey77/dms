import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
  type S3ClientConfig,
  type ServerSideEncryption as S3Sse,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BlobNotFoundError,
  InvalidRangeError,
  MultipartError,
  type BlobBody,
  type BlobHead,
  type BlobLocation,
  type BlobStore,
  type CompletedPart,
  type CopyOptions,
  type ListedBlob,
  type AsyncEncryptionResolver,
  type EncryptionResolver,
  type GetOptions,
  type GetResult,
  type MultipartInit,
  type PresignedRequest,
  type PresignGetOptions,
  type PresignPutOptions,
  type PutOptions,
  type PutResult,
  type UploadedPart,
} from './blob-store.js';
import { HashingStream, toReadable } from './hashing.js';
import { InvalidKeyError, parseTenantKey, type TenantKey } from './keys.js';

export interface S3BlobStoreOptions {
  client: S3Client;
  /**
   * Client used only to sign URLs handed to browsers, when the public endpoint differs from the
   * internal one (e.g. `http://localhost:9000` vs `http://minio:9000` in compose).
   */
  presignClient?: S3Client;
  /** Per-tenant SSE (D-36). `undefined` = bucket default (SSE-S3 in dev). */
  encryption?: EncryptionResolver | AsyncEncryptionResolver;
  /** Part size for streaming puts of unknown length (default 8 MiB). */
  partSize?: number;
  /** Concurrent parts for streaming puts (default 4). Memory ceiling = partSize * queueSize. */
  queueSize?: number;
  /**
   * Treat 403 on HEAD/GET/COPY as "missing". Set it when the credentials lack `s3:ListBucket`
   * (the compose `dms-app` user, D-36): S3 then answers 403 instead of 404 for missing keys.
   */
  forbiddenMeansNotFound?: boolean;
}

/**
 * Builds an `S3Client` suitable for MinIO and AWS. Checksums are only computed when required:
 * the SDK's default flexible checksums break presigned URLs on several S3-compatible stores.
 */
export function createS3Client(config: {
  endpoint?: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  extra?: Partial<S3ClientConfig>;
}): S3Client {
  return new S3Client({
    region: config.region ?? 'us-east-1',
    ...(config.endpoint && { endpoint: config.endpoint }),
    forcePathStyle: config.forcePathStyle ?? true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    ...config.extra,
  });
}

function status(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
}

function errName(err: unknown): string | undefined {
  return err instanceof S3ServiceException ? err.name : (err as { name?: string })?.name;
}

function isNotFound(err: unknown): boolean {
  const name = errName(err);
  return name === 'NoSuchKey' || name === 'NotFound' || (status(err) === 404 && name !== 'NoSuchUpload' && name !== 'NoSuchBucket');
}

const MULTIPART_ERRORS = new Set(['NoSuchUpload', 'InvalidPart', 'InvalidPartOrder', 'EntityTooSmall', 'MalformedXML']);

/** Encodes a key for `x-amz-copy-source` while keeping `/` separators. */
function encodeCopySource(bucket: string, key: string): string {
  return `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

const SSE_HEADER = 'x-amz-server-side-encryption';
const SSE_KMS_KEY_HEADER = 'x-amz-server-side-encryption-aws-kms-key-id';

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly presignClient: S3Client;

  constructor(private readonly options: S3BlobStoreOptions) {
    this.client = options.client;
    this.presignClient = options.presignClient ?? options.client;
  }

  private isMissing(err: unknown): boolean {
    return isNotFound(err) || (this.options.forbiddenMeansNotFound === true && status(err) === 403);
  }

  private check(loc: BlobLocation): void {
    if (!loc.bucket) throw new Error('bucket is required');
    parseTenantKey(loc.key);
  }

  private async sse(key: string): Promise<{ ServerSideEncryption?: S3Sse; SSEKMSKeyId?: string }> {
    const enc = await this.options.encryption?.(parseTenantKey(key).tenantId);
    if (!enc) return {};
    if (enc.kind === 'sse-s3') return { ServerSideEncryption: 'AES256' };
    return { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: enc.kmsKeyId };
  }

  private async sseHeaders(key: string): Promise<Record<string, string>> {
    const sse = await this.sse(key);
    const headers: Record<string, string> = {};
    if (sse.ServerSideEncryption) headers[SSE_HEADER] = sse.ServerSideEncryption;
    if (sse.SSEKMSKeyId) headers[SSE_KMS_KEY_HEADER] = sse.SSEKMSKeyId;
    return headers;
  }

  async put(loc: BlobLocation, body: BlobBody, options: PutOptions = {}): Promise<PutResult> {
    this.check(loc);
    const hasher = new HashingStream();
    const source = toReadable(body);
    const upload = new Upload({
      client: this.client,
      partSize: this.options.partSize ?? 8 * 1024 * 1024,
      queueSize: this.options.queueSize ?? 4,
      leavePartsOnError: false,
      params: {
        Bucket: loc.bucket,
        Key: loc.key,
        Body: hasher,
        ...(options.contentType && { ContentType: options.contentType }),
        ...(options.metadata && { Metadata: options.metadata }),
        ...(await this.sse(loc.key)),
      },
    });
    // Feed the hasher concurrently; Upload consumes it.
    const feeding = pipeline(source, hasher);
    let result: Awaited<ReturnType<Upload['done']>>;
    try {
      [result] = await Promise.all([upload.done(), feeding]);
    } catch (err) {
      source.destroy();
      hasher.destroy();
      await feeding.catch(() => undefined);
      throw err;
    }
    if (options.contentLength !== undefined && options.contentLength !== hasher.byteCount) {
      await this.delete(loc);
      throw new Error(`content length mismatch: declared ${options.contentLength}, got ${hasher.byteCount}`);
    }
    return { sha256: hasher.sha256, size: hasher.byteCount, etag: result.ETag ?? '' };
  }

  async get(loc: BlobLocation, options: GetOptions = {}): Promise<GetResult> {
    this.check(loc);
    const r = options.range;
    if (r && (r.start < 0 || (r.end !== undefined && r.end < r.start))) {
      throw new InvalidRangeError(`invalid range ${r.start}-${r.end ?? ''}`);
    }
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: loc.bucket,
          Key: loc.key,
          ...(r && { Range: `bytes=${r.start}-${r.end ?? ''}` }),
        }),
      );
      const contentLength = res.ContentLength ?? 0;
      let size = contentLength;
      let range: { start: number; end: number } | undefined;
      const cr = res.ContentRange && /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.ContentRange);
      if (cr) {
        range = { start: Number(cr[1]), end: Number(cr[2]) };
        size = Number(cr[3]);
      } else if (r) {
        range = { start: 0, end: Math.max(contentLength - 1, 0) };
      }
      return {
        body: res.Body as Readable,
        contentLength,
        size,
        contentType: res.ContentType,
        etag: res.ETag ?? '',
        lastModified: res.LastModified,
        metadata: res.Metadata ?? {},
        ...(range && { range }),
      };
    } catch (err) {
      if (status(err) === 416 || errName(err) === 'InvalidRange') throw new InvalidRangeError(String(err));
      if (this.isMissing(err)) throw new BlobNotFoundError(loc);
      throw err;
    }
  }

  async head(loc: BlobLocation): Promise<BlobHead | null> {
    this.check(loc);
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: loc.bucket, Key: loc.key }));
      return {
        size: res.ContentLength ?? 0,
        contentType: res.ContentType,
        etag: res.ETag ?? '',
        lastModified: res.LastModified,
        metadata: res.Metadata ?? {},
      };
    } catch (err) {
      if (this.isMissing(err)) return null;
      throw err;
    }
  }

  async list(bucket: string, prefix: string, options: { limit?: number } = {}): Promise<ListedBlob[]> {
    parseTenantKey(`${prefix}x`);
    if (!prefix.endsWith('/')) throw new InvalidKeyError('list prefix must end with "/"');
    const limit = options.limit ?? 1000;
    const out: ListedBlob[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: Math.min(limit - out.length, 1000), ContinuationToken: token }));
      for (const o of res.Contents ?? []) if (o.Key) out.push({ key: o.Key as TenantKey, size: o.Size ?? 0, lastModified: o.LastModified });
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token && out.length < limit);
    return out;
  }

  async copy(source: BlobLocation, target: BlobLocation, options: CopyOptions = {}): Promise<void> {
    this.check(source);
    this.check(target);
    const replace = options.contentType !== undefined || options.metadata !== undefined;
    try {
      await this.client.send(
        new CopyObjectCommand({
          Bucket: target.bucket,
          Key: target.key,
          CopySource: encodeCopySource(source.bucket, source.key),
          ...(replace && {
            MetadataDirective: 'REPLACE',
            ...(options.contentType && { ContentType: options.contentType }),
            Metadata: options.metadata ?? {},
          }),
          ...(await this.sse(target.key)),
        }),
      );
    } catch (err) {
      if (this.isMissing(err)) throw new BlobNotFoundError(source);
      throw err;
    }
  }

  async delete(loc: BlobLocation): Promise<void> {
    this.check(loc);
    await this.client.send(new DeleteObjectCommand({ Bucket: loc.bucket, Key: loc.key }));
  }

  async presignGet(loc: BlobLocation, options: PresignGetOptions): Promise<PresignedRequest> {
    this.check(loc);
    const url = await getSignedUrl(
      this.presignClient,
      new GetObjectCommand({
        Bucket: loc.bucket,
        Key: loc.key,
        ...(options.responseContentDisposition && { ResponseContentDisposition: options.responseContentDisposition }),
        ...(options.responseContentType && { ResponseContentType: options.responseContentType }),
      }),
      { expiresIn: options.expiresInSeconds },
    );
    return { method: 'GET', url, headers: {}, expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000) };
  }

  async presignPut(loc: BlobLocation, options: PresignPutOptions): Promise<PresignedRequest> {
    this.check(loc);
    const sseHeaders = await this.sseHeaders(loc.key);
    const url = await getSignedUrl(
      this.presignClient,
      new PutObjectCommand({
        Bucket: loc.bucket,
        Key: loc.key,
        ...(options.contentType && { ContentType: options.contentType }),
        ...(await this.sse(loc.key)),
      }),
      {
        expiresIn: options.expiresInSeconds,
        signableHeaders: new Set(['content-type', ...Object.keys(sseHeaders)]),
        unhoistableHeaders: new Set(Object.keys(sseHeaders)),
      },
    );
    const headers: Record<string, string> = { ...sseHeaders };
    if (options.contentType) headers['content-type'] = options.contentType;
    return { method: 'PUT', url, headers, expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000) };
  }

  async createMultipart(loc: BlobLocation, options: { contentType?: string } = {}): Promise<MultipartInit> {
    this.check(loc);
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: loc.bucket,
        Key: loc.key,
        ...(options.contentType && { ContentType: options.contentType }),
        ...(await this.sse(loc.key)),
      }),
    );
    if (!res.UploadId) throw new MultipartError('no UploadId returned');
    return { uploadId: res.UploadId };
  }

  async presignUploadPart(
    loc: BlobLocation,
    uploadId: string,
    partNumber: number,
    options: { expiresInSeconds: number },
  ): Promise<PresignedRequest> {
    this.check(loc);
    const url = await getSignedUrl(
      this.presignClient,
      new UploadPartCommand({ Bucket: loc.bucket, Key: loc.key, UploadId: uploadId, PartNumber: partNumber }),
      { expiresIn: options.expiresInSeconds },
    );
    return { method: 'PUT', url, headers: {}, expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000) };
  }

  private async multipartCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const name = errName(err);
      if (name && MULTIPART_ERRORS.has(name)) throw new MultipartError(`${name}: ${(err as Error).message}`);
      throw err;
    }
  }

  async uploadPart(loc: BlobLocation, uploadId: string, partNumber: number, body: Uint8Array): Promise<CompletedPart> {
    this.check(loc);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new MultipartError(`invalid part number ${partNumber}`);
    }
    const res = await this.multipartCall(() =>
      this.client.send(
        new UploadPartCommand({
          Bucket: loc.bucket,
          Key: loc.key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: body,
          ContentLength: body.length,
        }),
      ),
    );
    return { partNumber, etag: res.ETag ?? '' };
  }

  async listParts(loc: BlobLocation, uploadId: string): Promise<UploadedPart[]> {
    this.check(loc);
    const parts: UploadedPart[] = [];
    let marker: string | undefined;
    for (;;) {
      const res = await this.multipartCall(() =>
        this.client.send(
          new ListPartsCommand({
            Bucket: loc.bucket,
            Key: loc.key,
            UploadId: uploadId,
            ...(marker && { PartNumberMarker: marker }),
          }),
        ),
      );
      for (const p of res.Parts ?? []) {
        parts.push({ partNumber: p.PartNumber ?? 0, etag: p.ETag ?? '', size: p.Size ?? 0 });
      }
      if (!res.IsTruncated || !res.NextPartNumberMarker) break;
      marker = res.NextPartNumberMarker;
    }
    return parts;
  }

  async completeMultipart(loc: BlobLocation, uploadId: string, parts: CompletedPart[]): Promise<{ etag: string }> {
    this.check(loc);
    if (parts.length === 0) throw new MultipartError('no parts given');
    const res = await this.multipartCall(() =>
      this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: loc.bucket,
          Key: loc.key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
        }),
      ),
    );
    return { etag: res.ETag ?? '' };
  }

  async abortMultipart(loc: BlobLocation, uploadId: string): Promise<void> {
    this.check(loc);
    try {
      await this.client.send(new AbortMultipartUploadCommand({ Bucket: loc.bucket, Key: loc.key, UploadId: uploadId }));
    } catch (err) {
      if (errName(err) === 'NoSuchUpload' || status(err) === 404) return;
      throw err;
    }
  }
}
