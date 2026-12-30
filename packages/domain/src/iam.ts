/**
 * System permissions and roles (D-16, revised by D-35: tenant-scoped). Permissions are role-based and separate from
 * ACLs; **roles never bypass the ACL for content**. The SQL seed `app_seed_tenant_iam()` (migration 0013) writes
 * the same roles; an integration test keeps the two in sync.
 */

/** The permission catalogue. Keys never change; add new ones at the end. */
export const PERMISSIONS = {
  'admin.users': 'Manage users, groups and group members; deactivate users; assign roles',
  'admin.roles': 'Create, edit and delete roles',
  'admin.acls': 'Create and edit named (shared) ACLs',
  'admin.templates': 'Manage metadata templates (Phase 4)',
  'admin.volumes': 'Manage storage volumes (Phase 10)',
  'admin.pipeline': 'Operate the ingest pipeline (Phase 8)',
  'admin.workflows': 'Manage workflow definitions (Phase 12)',
  'capture.review': 'See documents still in capture (status filter overlay)',
  'review.process': 'Work the review queue: claim, correct and submit or reject items (Phase 9)',
  'records.manage': 'Manage retention schedules and records (Phase 14)',
  'records.legal_hold': 'Apply and release legal holds (Phase 14)',
  'records.dispose_approve': 'Approve disposition batches (Phase 15)',
  'audit.read': 'Read the tenant audit log (GET /audit)',
  'audit.export': 'Export the audit log (Phase 15)',
  'acl.break_glass': 'Read a document without an ACL entry, with a reason (high-severity audit)',
  'ingest.read': "See every user's ingest jobs (PIPE GET /ingest)",
  'ingest.admin': "Retry and cancel every user's ingest jobs (PIPE)",
  'admin.stamps': 'Manage the annotation stamp catalogue (Phase 6)',
  'admin.tenant': 'Workspace settings and branding, identity providers, usage against quota and support-access approvals (Phase 7)',
  'documents.purge': 'Permanently delete documents from the trash; cannot be undone',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as Permission[];

export function isPermission(p: string): p is Permission {
  return Object.prototype.hasOwnProperty.call(PERMISSIONS, p);
}

export interface SystemRoleSpec {
  key: string;
  name: string;
  description: string;
  permissions: readonly Permission[];
}

/** The 4 system roles (D-16). Their permissions are fixed; their names may be edited. */
export const SYSTEM_ROLES: readonly SystemRoleSpec[] = [
  {
    key: 'admin',
    name: 'Administrator',
    description: 'Tenant administration. Owner on the root folder through the root ACL, not by bypass.',
    permissions: [
      'admin.users',
      'admin.roles',
      'admin.acls',
      'admin.templates',
      'admin.volumes',
      'admin.pipeline',
      'admin.workflows',
      'admin.stamps',
      'admin.tenant',
      'capture.review',
      'review.process',
      'documents.purge',
      'audit.read',
      'acl.break_glass',
      'ingest.read',
      'ingest.admin',
    ],
  },
  { key: 'indexer', name: 'Indexer', description: 'Reviews and indexes captured documents.', permissions: ['capture.review', 'review.process'] },
  {
    key: 'records-manager',
    name: 'Records manager',
    description: 'Retention, legal holds and disposition.',
    permissions: ['records.manage', 'records.legal_hold', 'records.dispose_approve'],
  },
  { key: 'auditor', name: 'Auditor', description: 'Reads and exports the audit log.', permissions: ['audit.read', 'audit.export', 'ingest.read'] },
];

export const SYSTEM_ROLE_KEYS = SYSTEM_ROLES.map((r) => r.key);

export function isSystemRole(key: string): boolean {
  return SYSTEM_ROLE_KEYS.includes(key);
}

/** Union of the permissions of the given roles (unknown strings are dropped). */
export function permissionsOf(roles: readonly { permissions: readonly string[] }[]): Permission[] {
  const set = new Set<Permission>();
  for (const r of roles) for (const p of r.permissions) if (isPermission(p)) set.add(p);
  return PERMISSION_KEYS.filter((k) => set.has(k));
}

/** Role keys: lowercase, digits and dashes. */
export const ROLE_KEY_RE = /^[a-z][a-z0-9-]{1,62}$/;
