/**
 * Phase 2 helpers and UI-side names over the generated model (docs/planning/phase2-interfaces.md §12).
 * The wire shapes (ResourceAcl, AclEntry, Principal, EffectiveRights, AdminUser, Role, GroupRef, RoleRef, Me,
 * DocumentListItem, IngestJob…) come from `../generated/model`; this file only adds rights/presets, the
 * permission list and aliases the screens were written against.
 */
import type {
  AdminUserPage,
  CreateRole,
  DocumentListItem,
  DocumentListPage,
  IngestJob,
  Me,
  PrincipalList,
  RoleList,
  UpdateResourceAcl,
  UpdateRole,
} from '../generated/model';

/* ------------------------------------------------------------------ rights (D-02, D-16) */

/** The 13 wire names, in bit order (bit i = 1 << i). Same list as `@dms/contracts` `RIGHT_NAMES`. */
export const RIGHT_NAMES = [
  'readMeta',
  'readContent',
  'download',
  'annotate',
  'editMeta',
  'editContent',
  'create',
  'delete',
  'manageAcl',
  'viewUnredacted',
  'redact',
  'startWorkflow',
  'manageRecords',
] as const;
export type Right = (typeof RIGHT_NAMES)[number];

export type PresetName = 'viewer' | 'reader' | 'contributor' | 'editor' | 'owner';

/** UI-only presets (conception §2.1): Viewer = 3, Reader = 7, Contributor = 7|8|16|32|64|2048, Editor = Contributor|128|1024, Owner = all. */
export const RIGHT_PRESETS: Record<PresetName, readonly Right[]> = {
  viewer: ['readMeta', 'readContent'],
  reader: ['readMeta', 'readContent', 'download'],
  contributor: ['readMeta', 'readContent', 'download', 'annotate', 'editMeta', 'editContent', 'create', 'startWorkflow'],
  editor: ['readMeta', 'readContent', 'download', 'annotate', 'editMeta', 'editContent', 'create', 'delete', 'redact', 'startWorkflow'],
  owner: RIGHT_NAMES,
};
export const PRESET_NAMES = Object.keys(RIGHT_PRESETS) as PresetName[];

/** Rights sorted in bit order, without duplicates. */
export function normalizeRights(rights: readonly string[]): Right[] {
  const set = new Set(rights);
  return RIGHT_NAMES.filter((r) => set.has(r));
}

/** The preset whose rights equal `rights` exactly, or null ("Custom"). */
export function presetOf(rights: readonly string[]): PresetName | null {
  const key = normalizeRights(rights).join(',');
  return PRESET_NAMES.find((p) => RIGHT_PRESETS[p].join(',') === key) ?? null;
}

/* ------------------------------------------------------------------ principals and ACLs (T2.04) */

/** `PUT /{folders|documents}/{id}/acl` body (If-Match required); see the contract §2.1. */
export type PutAclRequest = UpdateResourceAcl;

export type PrincipalsPage = PrincipalList;

/* ------------------------------------------------------------------ me (Phase 2 additions) */

/** System permissions (D-16 + CORE Phase 2 catalogue, `GET /permissions`), tenant-scoped. */
export const PERMISSION_NAMES = [
  'admin.users',
  'admin.roles',
  'admin.acls',
  'admin.templates',
  'admin.volumes',
  'admin.pipeline',
  'admin.workflows',
  'capture.review',
  'review.process',
  'records.manage',
  'records.legal_hold',
  'records.dispose_approve',
  'audit.read',
  'audit.export',
  'acl.break_glass',
  'ingest.read',
  'ingest.admin',
  'admin.stamps',
  'admin.tenant',
  'documents.purge',
] as const;
export type Permission = (typeof PERMISSION_NAMES)[number];

/** `GET /me` with Phase 2's groups, roles and permissions (now part of the generated `Me`). */
export type MeWithAccess = Me;

/* ------------------------------------------------------------------ move, trash, restore (T2.06) */

export interface MoveRequest {
  targetFolderId: string;
}

/** A row of `GET /documents?status=trashed&trashedBy=me` (`FolderChild` row + folderId, folderPath, trashedAt/By). */
export type TrashedDocument = DocumentListItem;
export type TrashedDocumentsPage = DocumentListPage;

/* ------------------------------------------------------------------ identity admin (T2.05) */

/** CORE: `active` | `disabled` (`PATCH /users/{id} {status}`). */
export type UserStatus = 'active' | 'disabled';

export type AdminUsersPage = AdminUserPage;
export type RolesPage = RoleList;
export type CreateRoleRequest = CreateRole;
export type UpdateRoleRequest = UpdateRole;

/* ------------------------------------------------------------------ ingest operations (T2.20) */

/** PIPE (T2.20): `retryable` says whether `POST /ingest/{id}/retry` would be accepted (409 `INGEST_NOT_RETRYABLE` otherwise). */
export function isRetryable(job: Pick<IngestJob, 'status' | 'retryable'>): boolean {
  return job.status === 'failed' && job.retryable;
}

/**
 * Cancel is offered while a job is in flight. PIPE (T2.20) also accepts cancelling a `failed` job (`cancellable`),
 * but the UI keeps a failed job visible as failed ("Failed: malware detected (quarantined)") instead.
 */
export function isCancellable(job: Pick<IngestJob, 'status' | 'cancellable'>): boolean {
  return job.cancellable && job.status !== 'failed';
}
