import { describe, expect, it } from 'vitest';
import { KesTenantKms, type KesTransport } from './kes-kms.js';

const T = { id: '0190a8e2-7c4b-7def-8abc-00000000000a', slug: 'acme' };

describe('KesTenantKms (T7.20)', () => {
  it('creates one key per tenant and is idempotent when KES says it exists', async () => {
    const calls: string[] = [];
    const keys = new Set<string>();
    const transport: KesTransport = async (method, path) => {
      calls.push(`${method} ${path}`);
      const name = decodeURIComponent(path.split('/').pop()!);
      if (method === 'POST') {
        if (keys.has(name)) return { status: 400, body: '{"message":"key already exists"}' };
        keys.add(name);
        return { status: 200, body: '' };
      }
      return keys.delete(name) ? { status: 200, body: '' } : { status: 404, body: '' };
    };
    const kms = new KesTenantKms(transport, 'dms-tenant-');
    expect(await kms.ensureKey(T)).toBe(`dms-tenant-${T.id}`);
    expect(await kms.ensureKey(T)).toBe(`dms-tenant-${T.id}`); // second call: 400 exists -> same ref
    expect(keys.size).toBe(1);
    await kms.scheduleDeletion(T);
    await kms.scheduleDeletion(T); // already gone: no error
    expect(calls[0]).toBe(`POST /v1/key/create/dms-tenant-${T.id}`);
  });

  it('fails on a KES error (the provisioning step is retried)', async () => {
    const kms = new KesTenantKms(async () => ({ status: 403, body: 'forbidden' }));
    await expect(kms.ensureKey(T)).rejects.toThrow(/HTTP 403/);
  });
});
