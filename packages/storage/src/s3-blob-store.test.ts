import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { S3ServiceException, type S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { BlobNotFoundError, InvalidRangeError } from './blob-store.js';
import { tenantKeys } from './keys.js';
import { S3BlobStore, createS3Client } from './s3-blob-store.js';

/** Unit tests of the S3 adapter's mapping logic (no network). The full contract runs in test:int. */
const tenant = randomUUID();
const loc = { bucket: 'dms-primary', key: tenantKeys(tenant).path('a=b', 'c.pdf') };

function s3Error(name: string, httpStatusCode: number): S3ServiceException {
  return new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode } });
}

function stubStore(send: (cmd: { input: unknown; constructor: { name: string } }) => unknown) {
  const client = { send: vi.fn(async (cmd) => send(cmd)) } as unknown as S3Client;
  return { store: new S3BlobStore({ client }), client };
}

describe('S3BlobStore (stubbed client)', () => {
  it('maps NoSuchKey to BlobNotFoundError and 404 head to null', async () => {
    const { store } = stubStore((cmd) => {
      throw cmd.constructor.name === 'HeadObjectCommand' ? s3Error('NotFound', 404) : s3Error('NoSuchKey', 404);
    });
    await expect(store.get(loc)).rejects.toBeInstanceOf(BlobNotFoundError);
    expect(await store.head(loc)).toBeNull();
    await expect(store.copy(loc, loc)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it('403 is an error unless forbiddenMeansNotFound (app user without ListBucket)', async () => {
    const client = {
      send: vi.fn(async () => {
        throw s3Error('AccessDenied', 403);
      }),
    } as unknown as S3Client;
    await expect(new S3BlobStore({ client }).head(loc)).rejects.toThrow();
    const lenient = new S3BlobStore({ client, forbiddenMeansNotFound: true });
    expect(await lenient.head(loc)).toBeNull();
    await expect(lenient.get(loc)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it('maps 416 to InvalidRangeError and parses Content-Range', async () => {
    const { store } = stubStore((cmd) => {
      const input = cmd.input as { Range?: string };
      if (input.Range === 'bytes=50-') throw s3Error('InvalidRange', 416);
      return {
        Body: Readable.from([Buffer.from('2345')]),
        ContentLength: 4,
        ContentRange: 'bytes 2-5/10',
        ETag: '"e"',
      };
    });
    await expect(store.get(loc, { range: { start: 50 } })).rejects.toBeInstanceOf(InvalidRangeError);
    const res = await store.get(loc, { range: { start: 2, end: 5 } });
    expect(res).toMatchObject({ size: 10, contentLength: 4, range: { start: 2, end: 5 } });
  });

  it('encodes the copy source and applies per-tenant SSE-KMS', async () => {
    const calls: unknown[] = [];
    const client = { send: vi.fn(async (cmd: { input: unknown }) => calls.push(cmd.input)) } as unknown as S3Client;
    const store = new S3BlobStore({
      client,
      encryption: (t) => ({ kind: 'sse-kms', kmsKeyId: `tenant-${t}` }),
    });
    await store.copy(loc, { bucket: 'dms-derived', key: loc.key });
    expect(calls[0]).toMatchObject({
      Bucket: 'dms-derived',
      CopySource: `dms-primary/tenants/${tenant}/a%3Db/c.pdf`,
      ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: `tenant-${tenant}`,
    });
  });

  it('accepts an async resolver (tenant key read from the database); no key means no SSE header', async () => {
    const client = createS3Client({ endpoint: 'http://localhost:9000', accessKeyId: 'k', secretAccessKey: 's' });
    const withKey = new S3BlobStore({ client, encryption: async () => ({ kind: 'sse-kms', kmsKeyId: 'tenant-key' }) });
    const noKey = new S3BlobStore({ client, encryption: async () => undefined });
    const a = await withKey.presignPut(loc, { expiresInSeconds: 60 });
    expect(a.headers['x-amz-server-side-encryption-aws-kms-key-id']).toBe('tenant-key');
    const b = await noKey.presignPut(loc, { expiresInSeconds: 60 });
    expect(b.headers).toEqual({});
  });

  it('presigns PUT with signed content type and SSE headers returned to the client', async () => {
    const client = createS3Client({ endpoint: 'http://localhost:9000', accessKeyId: 'k', secretAccessKey: 's' });
    const store = new S3BlobStore({ client, encryption: () => ({ kind: 'sse-kms', kmsKeyId: 'kid' }) });
    const req = await store.presignPut(loc, { expiresInSeconds: 60, contentType: 'application/pdf' });
    const url = new URL(req.url);
    expect(url.host).toBe('localhost:9000');
    expect(url.pathname).toBe(`/dms-primary/tenants/${tenant}/a%3Db/c.pdf`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('x-amz-server-side-encryption');
    expect(req.headers).toEqual({
      'content-type': 'application/pdf',
      'x-amz-server-side-encryption': 'aws:kms',
      'x-amz-server-side-encryption-aws-kms-key-id': 'kid',
    });
    const get = await store.presignGet(loc, { expiresInSeconds: 60, responseContentDisposition: 'inline' });
    expect(new URL(get.url).searchParams.get('response-content-disposition')).toBe('inline');
    client.destroy();
  });
});
