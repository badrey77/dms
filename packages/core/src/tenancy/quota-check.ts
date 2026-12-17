import { sql, type Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';

/** Bytes of content the tenant stores (all blobs, renditions included). Runs in a tenant transaction. */
export async function storageUsedBytes(trx: Tx): Promise<number> {
  const r = await sql<{ n: string }>`select coalesce(sum(size_bytes), 0)::text as n from file_blob`.execute(trx);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * D-38: the storage quota, checked at `POST /uploads` and again in `scan` (PIPE calls this with its own tenant
 * transaction). Throws 422 `QUOTA_EXCEEDED` with `limit: {metric: 'storageBytes', limit, used, requested}`.
 * Unlimited plans (null) always pass.
 */
export async function assertStorageQuota(trx: Tx, requestedBytes: number): Promise<void> {
  const row = await trx.selectFrom('tenant_upload_limits').select('storage_bytes').executeTakeFirst();
  if (!row || row.storage_bytes == null) return;
  const limit = Number(row.storage_bytes);
  const used = await storageUsedBytes(trx);
  if (used + requestedBytes > limit) {
    throw new AppError('QUOTA_EXCEEDED', `Storage quota exceeded (${formatBytes(limit)})`, {
      limit: { metric: 'storageBytes', limit, used, requested: requestedBytes },
    });
  }
}

/** The user cap, checked when a user would be created (JIT provisioning, invitations). */
export async function assertUserQuota(trx: Tx): Promise<void> {
  const row = await trx.selectFrom('tenant_upload_limits').select('users').executeTakeFirst();
  if (!row || row.users == null) return;
  const limit = Number(row.users);
  const r = await sql<{ n: string }>`select count(*)::text as n from "user" where status = 'active'`.execute(trx);
  const used = Number(r.rows[0]?.n ?? 0);
  if (used >= limit) {
    throw new AppError('QUOTA_EXCEEDED', `User limit reached (${limit}): ask your administrator to raise the plan`, {
      limit: { metric: 'users', limit, used, requested: 1 },
    });
  }
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${+(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${+(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${+(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
