export type TenantStatus = 'provisioning' | 'active' | 'suspended' | 'deleting' | 'deleted';

/** A tenant as resolved from the Host (T0.13). Safe to keep in CLS: holds a secret *reference*, never a secret. */
export interface ResolvedTenant {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  oidc: { issuer: string; clientId: string; clientSecretRef: string } | null;
  /** First tenant admin (`--admin-email`, D-39 step 5): gets the `admin` role at JIT provisioning (Phase 2). */
  adminEmail?: string | null;
}

/** Slugs that can never be tenants (D-32). */
export const RESERVED_SLUGS: readonly string[] = ['www', 'api', 'app', 'auth', 'platform', 'admin', 'console', 'static', 'mail', 'status'];

export const SLUG_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

export function validateSlug(slug: string): string | null {
  if (!SLUG_RE.test(slug)) return 'must be 2–32 chars: lowercase letters, digits and dashes, starting with a letter';
  if (RESERVED_SLUGS.includes(slug)) return `"${slug}" is reserved`;
  return null;
}
