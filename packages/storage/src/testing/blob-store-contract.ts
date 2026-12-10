import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlobNotFoundError,
  InvalidRangeError,
  MIN_PART_SIZE,
  MultipartError,
  type BlobLocation,
  type BlobStore,
  type PresignedRequest,
} from '../blob-store.js';
import { readAll, sha256Hex } from '../hashing.js';
import { InvalidKeyError, tenantKeys, type TenantKey } from '../keys.js';

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface BlobStoreContractContext {
  store: BlobStore;
  /** Two distinct, existing buckets. */
  bucket: string;
  otherBucket: string;
  /** Sends a presigned request the way a browser would. */
  send(request: PresignedRequest, body?: Uint8Array): Promise<HttpResult>;
  teardown?(): Promise<void>;
}

/** Sends a presigned request over real HTTP (S3 adapters). */
export async function fetchPresigned(request: PresignedRequest, body?: Uint8Array): Promise<HttpResult> {
  const res = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(body && { body }),
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  return { status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) };
}

/**
 * Shared `BlobStore` contract (T0.22). Every adapter runs it: the in-memory fake in unit tests,
 * the S3 adapter against MinIO in `test:int`.
 */
export function blobStoreContract(name: string, setup: () => Promise<BlobStoreContractContext>): void {
  describe(`BlobStore contract: ${name}`, () => {
    let ctx: BlobStoreContractContext;
    const keys = tenantKeys(randomUUID());
    const loc = (bucket: string, key: TenantKey): BlobLocation => ({ bucket, key });
    const primary = (key: TenantKey) => loc(ctx.bucket, key);
    const unique = () => keys.path('contract', randomUUID());

    beforeAll(async () => {
      ctx = await setup();
    }, 180_000);
    afterAll(async () => {
      await ctx?.teardown?.();
    });

    it('put/get/head round-trips bytes, sha256, content type and metadata', async () => {
      const data = Buffer.from('hello, tenant');
      const l = primary(unique());
      const put = await ctx.store.put(l, data, { contentType: 'text/plain', metadata: { origin: 'test' } });
      expect(put).toMatchObject({ sha256: sha256Hex(data), size: data.length });
      expect(put.etag).not.toBe('');

      const head = await ctx.store.head(l);
      expect(head).toMatchObject({ size: data.length, contentType: 'text/plain', metadata: { origin: 'test' } });

      const got = await ctx.store.get(l);
      expect(got.size).toBe(data.length);
      expect(got.contentLength).toBe(data.length);
      expect(got.range).toBeUndefined();
      expect(await readAll(got.body)).toEqual(data);
    });

    it('streams a large body of unknown length and hashes it', async () => {
      const chunk = randomBytes(1024 * 1024);
      const chunks = Array.from({ length: 11 }, () => chunk);
      const expected = sha256Hex(Buffer.concat(chunks));
      const l = primary(unique());
      const put = await ctx.store.put(l, Readable.from(chunks), { contentType: 'application/octet-stream' });
      expect(put.sha256).toBe(expected);
      expect(put.size).toBe(11 * 1024 * 1024);
      expect((await ctx.store.head(l))?.size).toBe(11 * 1024 * 1024);
    }, 60_000);

    it('rejects a body whose length differs from the declared contentLength', async () => {
      const l = primary(unique());
      await expect(ctx.store.put(l, Buffer.from('abc'), { contentLength: 4 })).rejects.toThrow();
    });

    it('content-addressed keys: same bytes, same key', async () => {
      const data = Buffer.from(`cas-${randomUUID()}`);
      const key = keys.blob(sha256Hex(data));
      const first = await ctx.store.put(primary(key), data);
      const second = await ctx.store.put(primary(key), data);
      expect(second.sha256).toBe(first.sha256);
      expect(key).toMatch(/\/sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
    });

    it('missing objects: head -> null, get/copy -> BlobNotFoundError', async () => {
      const l = primary(unique());
      expect(await ctx.store.head(l)).toBeNull();
      await expect(ctx.store.get(l)).rejects.toBeInstanceOf(BlobNotFoundError);
      await expect(ctx.store.copy(l, primary(unique()))).rejects.toBeInstanceOf(BlobNotFoundError);
    });

    it('ranged get', async () => {
      const data = Buffer.from('0123456789');
      const l = primary(unique());
      await ctx.store.put(l, data);

      const mid = await ctx.store.get(l, { range: { start: 2, end: 5 } });
      expect((await readAll(mid.body)).toString()).toBe('2345');
      expect(mid).toMatchObject({ size: 10, contentLength: 4, range: { start: 2, end: 5 } });

      const tail = await ctx.store.get(l, { range: { start: 7 } });
      expect((await readAll(tail.body)).toString()).toBe('789');
      expect(tail.range).toEqual({ start: 7, end: 9 });

      const clamped = await ctx.store.get(l, { range: { start: 8, end: 100 } });
      expect((await readAll(clamped.body)).toString()).toBe('89');

      await expect(ctx.store.get(l, { range: { start: 10 } })).rejects.toBeInstanceOf(InvalidRangeError);
    });

    it('copy across buckets keeps bytes and content type; can replace metadata', async () => {
      const data = Buffer.from('copy me');
      const src = primary(unique());
      await ctx.store.put(src, data, { contentType: 'text/plain', metadata: { a: '1' } });

      const dst = loc(ctx.otherBucket, unique());
      await ctx.store.copy(src, dst);
      expect(await readAll((await ctx.store.get(dst)).body)).toEqual(data);
      expect(await ctx.store.head(dst)).toMatchObject({ contentType: 'text/plain', metadata: { a: '1' } });

      const replaced = loc(ctx.otherBucket, unique());
      await ctx.store.copy(src, replaced, { contentType: 'application/pdf', metadata: { b: '2' } });
      const head = await ctx.store.head(replaced);
      expect(head?.contentType).toBe('application/pdf');
      expect(head?.metadata).toEqual({ b: '2' });
    });

    it('delete is idempotent', async () => {
      const l = primary(unique());
      await ctx.store.put(l, Buffer.from('x'));
      await ctx.store.delete(l);
      await ctx.store.delete(l);
      expect(await ctx.store.head(l)).toBeNull();
    });

    it('refuses keys outside tenants/<uuid>/', async () => {
      const bad = { bucket: ctx.bucket, key: 'sha256/ab/cd/x' as TenantKey };
      await expect(ctx.store.put(bad, Buffer.from('x'))).rejects.toBeInstanceOf(InvalidKeyError);
      await expect(ctx.store.head(bad)).rejects.toBeInstanceOf(InvalidKeyError);
      const traversal = { bucket: ctx.bucket, key: `${keys.path('a')}/../../other` as TenantKey };
      await expect(ctx.store.get(traversal)).rejects.toBeInstanceOf(InvalidKeyError);
    });

    it('presigned PUT then presigned GET', async () => {
      const data = Buffer.from('%PDF-1.7 fake');
      const l = primary(unique());
      const put = await ctx.store.presignPut(l, { expiresInSeconds: 60, contentType: 'application/pdf' });
      expect(put.method).toBe('PUT');
      expect(put.headers['content-type']).toBe('application/pdf');
      expect(put.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect((await ctx.send(put, data)).status).toBe(200);
      expect((await ctx.store.head(l))?.contentType).toBe('application/pdf');

      const get = await ctx.store.presignGet(l, {
        expiresInSeconds: 60,
        responseContentDisposition: 'attachment; filename="a.pdf"',
      });
      const res = await ctx.send(get);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(data);
      expect(res.headers['content-disposition']).toBe('attachment; filename="a.pdf"');
    });

    it('multipart: server-side and presigned parts, list, complete', async () => {
      const l = primary(unique());
      const { uploadId } = await ctx.store.createMultipart(l, { contentType: 'application/octet-stream' });
      const p1 = randomBytes(MIN_PART_SIZE);
      const p2 = randomBytes(1000);
      const part1 = await ctx.store.uploadPart(l, uploadId, 1, p1);

      const presigned = await ctx.store.presignUploadPart(l, uploadId, 2, { expiresInSeconds: 60 });
      const res = await ctx.send(presigned, p2);
      expect(res.status).toBe(200);
      const etag2 = res.headers['etag'];
      expect(etag2).toBeTruthy();

      const listed = await ctx.store.listParts(l, uploadId);
      expect(listed.map((p) => [p.partNumber, p.size])).toEqual([
        [1, p1.length],
        [2, p2.length],
      ]);

      await ctx.store.completeMultipart(l, uploadId, [part1, { partNumber: 2, etag: etag2 as string }]);
      const got = await ctx.store.get(l);
      expect(got.size).toBe(p1.length + p2.length);
      expect(sha256Hex(await readAll(got.body))).toBe(sha256Hex(Buffer.concat([p1, p2])));
    }, 60_000);

    it('multipart: a too-small non-final part fails to complete; abort discards the upload', async () => {
      const l = primary(unique());
      const { uploadId } = await ctx.store.createMultipart(l);
      const a = await ctx.store.uploadPart(l, uploadId, 1, Buffer.from('small'));
      const b = await ctx.store.uploadPart(l, uploadId, 2, Buffer.from('tail'));
      await expect(ctx.store.completeMultipart(l, uploadId, [a, b])).rejects.toBeInstanceOf(MultipartError);
      await ctx.store.abortMultipart(l, uploadId);
      await ctx.store.abortMultipart(l, uploadId);
      await expect(ctx.store.listParts(l, uploadId)).rejects.toBeInstanceOf(MultipartError);
      expect(await ctx.store.head(l)).toBeNull();
    });
  });
}
