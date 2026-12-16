import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { Env } from '@dms/config';
import type { TenantKmsPort } from './kms.port.js';

/** What the KES client needs from the transport; tests pass a fake. */
export type KesTransport = (method: 'POST' | 'DELETE', path: string) => Promise<{ status: number; body: string }>;

export function kesTransport(env: Pick<Env, 'KES_ENDPOINT' | 'KES_API_KEY' | 'KES_CA_FILE'>): KesTransport {
  const base = new URL(env.KES_ENDPOINT);
  const secure = base.protocol === 'https:';
  const ca = env.KES_CA_FILE ? readFileSync(env.KES_CA_FILE) : undefined;
  return (method, path) =>
    new Promise((resolve, reject) => {
      const req = (secure ? httpsRequest : httpRequest)(
        {
          hostname: base.hostname,
          port: base.port || (secure ? 443 : 80),
          path,
          method,
          headers: { ...(env.KES_API_KEY ? { authorization: `Bearer ${env.KES_API_KEY}` } : {}), 'content-length': 0 },
          ...(secure && ca ? { ca } : {}),
          timeout: 10_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('KES request timed out')));
      req.on('error', reject);
      req.end();
    });
}

/**
 * MinIO KES implementation of the tenant key hook (D-36, T7.20): one key `<prefix><tenantId>` per tenant, created through
 * the KES API. `ensureKey` is idempotent (KES answers 400/409 "key already exists" for an existing key). The returned
 * reference is the key name that MinIO receives as `x-amz-server-side-encryption-aws-kms-key-id`.
 */
export class KesTenantKms implements TenantKmsPort {
  constructor(
    private readonly transport: KesTransport,
    private readonly prefix = 'dms-tenant-',
  ) {}

  keyName(tenantId: string): string {
    return `${this.prefix}${tenantId}`;
  }

  async ensureKey(tenant: { id: string; slug: string }): Promise<string | null> {
    const name = this.keyName(tenant.id);
    const res = await this.transport('POST', `/v1/key/create/${encodeURIComponent(name)}`);
    if (res.status >= 200 && res.status < 300) return name;
    if ((res.status === 400 || res.status === 409) && /exist/i.test(res.body)) return name;
    throw new Error(`KES key creation for tenant ${tenant.slug} failed: HTTP ${res.status} ${res.body.slice(0, 200)}`);
  }

  async scheduleDeletion(tenant: { id: string; slug: string }): Promise<void> {
    const res = await this.transport('DELETE', `/v1/key/delete/${encodeURIComponent(this.keyName(tenant.id))}`);
    if (res.status >= 200 && res.status < 300) return;
    if (res.status === 404) return;
    throw new Error(`KES key deletion for tenant ${tenant.slug} failed: HTTP ${res.status}`);
  }
}
