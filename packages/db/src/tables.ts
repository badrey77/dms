/**
 * Tables in schema `public` that are NOT tenant-owned (D-32): no tenant_id, no RLS, reachable only through
 * core/tenancy and the dms_platform role. Every other table must pass the RLS coverage test.
 * Adding a table here needs an architecture review.
 */
export const PLATFORM_TABLES: readonly string[] = [
  'schema_migrations',
  'tenant',
  'tenant_domain',
  'tenant_idp',
  'tenant_quota',
  'platform_audit_event',
  // PIPE (T1.20): storage volumes are infrastructure (D-36); tenants read them through the volume_info view.
  'volume',
  // Phase 7 (T7.02-T7.07): plans, daily usage, support-access grants.
  'tenant_plan',
  'tenant_usage_daily',
  'support_access_grant',
];
