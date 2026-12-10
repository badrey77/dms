import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemoryBlobStore } from './memory-blob-store.js';
import { tenantKeys } from './keys.js';
import { blobStoreContract } from './testing/blob-store-contract.js';

blobStoreContract('MemoryBlobStore', async () => {
  const store = new MemoryBlobStore();
  return {
    store,
    bucket: 'dms-primary',
    otherBucket: 'dms-derived',
    send: (req, body) => store.executePresigned(req, body),
  };
});

describe('MemoryBlobStore specifics', () => {
  it('applies the per-tenant encryption resolver (SSE-KMS key per tenant)', async () => {
    const kms = randomUUID();
    const store = new MemoryBlobStore({
      encryption: (tenantId) => (tenantId === kms ? { kind: 'sse-kms', kmsKeyId: `tenant-${tenantId}` } : undefined),
    });
    const a = { bucket: 'b', key: tenantKeys(kms).path('x') };
    const b = { bucket: 'b', key: tenantKeys(randomUUID()).path('x') };
    await store.put(a, 'a');
    await store.put(b, 'b');
    expect(store.encryptionOf(a)).toEqual({ kind: 'sse-kms', kmsKeyId: `tenant-${kms}` });
    expect(store.encryptionOf(b)).toBeUndefined();
  });

  it('expired presigned URLs are refused', async () => {
    let now = 1_000_000;
    const store = new MemoryBlobStore({ now: () => now });
    const loc = { bucket: 'b', key: tenantKeys(randomUUID()).path('x') };
    const req = await store.presignPut(loc, { expiresInSeconds: 60 });
    now += 61_000;
    expect((await store.executePresigned(req, Buffer.from('x'))).status).toBe(403);
  });

  it('presigned PUT enforces the signed content type', async () => {
    const store = new MemoryBlobStore();
    const loc = { bucket: 'b', key: tenantKeys(randomUUID()).path('x') };
    const req = await store.presignPut(loc, { expiresInSeconds: 60, contentType: 'application/pdf' });
    const res = await store.executePresigned({ ...req, headers: { 'content-type': 'text/html' } }, Buffer.from('x'));
    expect(res.status).toBe(403);
  });
});
