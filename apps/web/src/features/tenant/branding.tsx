import { Icon } from '@dms/ui';
import { useState, useSyncExternalStore } from 'react';

/** Cache-buster for `GET /api/v1/tenant/logo`, bumped after a logo change so the header reloads it. */
let version = 0;
const listeners = new Set<() => void>();

export function bumpBranding() {
  version += 1;
  for (const l of listeners) l();
}

function useBrandingVersion(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
  );
}

export const LOGO_URL = '/api/v1/tenant/logo';

/**
 * The workspace logo (public `GET /tenant/logo`, T7.41) in the header; falls back to the DMS mark when the tenant has
 * none (the endpoint answers 404). Decorative: the tenant name is printed next to it.
 */
export function TenantLogo({ className = 'w-7 h-7' }: { className?: string }) {
  const v = useBrandingVersion();
  const [failedAt, setFailedAt] = useState<number | null>(null);
  if (failedAt === v) {
    return (
      <span className={`inline-flex items-center justify-center rounded-control bg-ink text-white ${className}`}>
        <Icon name="document" size={16} />
      </span>
    );
  }
  return <img src={`${LOGO_URL}?v=${v}`} alt="" className={`object-contain rounded-control ${className}`} onError={() => setFailedAt(v)} data-testid="tenant-logo" />;
}
