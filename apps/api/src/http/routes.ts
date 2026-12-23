/** Route prefixes (MASTER_PLAN §3.5): versioned API, unversioned BFF auth and health, platform API. */
export const API_V1 = 'api/v1';
export const PLATFORM_V1 = 'platform/v1';

/** Paths that never need a tenant (served on any host). */
export function isHostAgnostic(path: string): boolean {
  return path === '/metrics' || path.startsWith('/health/') || path.startsWith('/internal/') || path === '/health';
}
