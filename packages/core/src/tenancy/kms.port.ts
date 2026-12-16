/**
 * KMS key hook of provisioning (D-36, D-39 step 3). CORE ships the no-op; PIPE (T7.20) binds the KES-backed
 * implementation by providing `TENANT_KMS_PORT` (global provider) when its `kms` profile is on.
 */
export const TENANT_KMS_PORT = Symbol('TenantKmsPort');

export interface TenantKmsPort {
  /** Create (idempotently) the tenant's key; returns the reference stored in `tenant.kms_key_ref`, or null when none. */
  ensureKey(tenant: { id: string; slug: string }): Promise<string | null>;
  /** Schedule the key for deletion (crypto-shred, tenant deletion). */
  scheduleDeletion?(tenant: { id: string; slug: string }): Promise<void>;
}

export const NOOP_TENANT_KMS: TenantKmsPort = { ensureKey: async () => null };
