/**
 * Hand-written Phase 2 types (ACL, principals, move/trash, admin, ingest operations), aligned with CORE's
 * docs/planning/phase2-interfaces.md (branch phase2-core). Until the generated model carries them, the UI codes
 * against these shapes; the differences and assumptions are listed in docs/planning/phase2-interfaces-ui.md.
 */
import type { Document, IngestJob, Me, UserSummary } from '../generated/model';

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

export type PrincipalType = 'user' | 'group' | 'role' | 'everyone';

/** `GET /principals?q=` item; also the principal of an ACL entry. `id` is null for `everyone`. */
export interface Principal {
  type: PrincipalType;
  id: string | null;
  displayName: string;
  /** Email for users, role key for roles, group source for groups (CORE `secondary`). */
  secondary?: string | null;
  status?: string | null;
}

export interface AclEntry {
  principal: Principal;
  /** Allow rights (v1 is allow-only, D-02). */
  rights: Right[];
  /** Server-computed preset name, or null when custom (the UI recomputes it from `rights`). */
  preset?: string | null;
}

export interface ResourceRef {
  type: 'folder' | 'document';
  id: string;
  name: string;
}

/** `GET /{folders|documents}/{id}/acl` (+ `ETag: W/"<rowVersion>"` of the ACL). */
export interface ResourceAcl {
  resource: ResourceRef;
  /** Effective ACL id (shared by every inheriting resource). */
  aclId: string;
  /** Set for a named (shared) ACL. */
  aclName?: string | null;
  inherited: boolean;
  /** The folder whose ACL applies when `inherited` (null on the root and on an own ACL). */
  inheritedFrom: ResourceRef | null;
  entries: AclEntry[];
  /** The caller's effective rights on the resource. */
  rights?: Right[];
  rowVersion: number;
}

/**
 * `PUT /{folders|documents}/{id}/acl` body (If-Match required): `{inherit: true}` restores inheritance;
 * `{inherit: false, entries}` sets an own ACL of exactly these entries (the UI always sends them when breaking,
 * pre-filled with the copied inherited entries). 400 `VALIDATION_FAILED` when no entry keeps `manageAcl`.
 */
export interface PutAclRequest {
  inherit: boolean;
  entries?: Array<{ principalType: PrincipalType; principalId: string | null; rights: Right[] }>;
  aclId?: string;
}

/** `GET /{folders|documents}/{id}/effective-rights?principalType=&principalId=` (default: the caller). */
export interface EffectiveRights {
  principal: Principal;
  rights: Right[];
  /** Rights from the ACL alone, before overlays (lock, legal hold…). */
  aclRights?: Right[];
}

export interface PrincipalsPage {
  items: Principal[];
}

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
  'records.manage',
  'records.legal_hold',
  'records.dispose_approve',
  'audit.read',
  'audit.export',
  'acl.break_glass',
  'ingest.read',
  'ingest.admin',
] as const;
export type Permission = (typeof PERMISSION_NAMES)[number];

export interface RoleRef {
  id: string;
  key: string;
  name: string;
}

export interface GroupRef {
  id: string;
  name: string;
}

/** `GET /me` with Phase 2's groups, roles and permissions. */
export type MeWithAccess = Me & {
  groups?: GroupRef[];
  roles?: RoleRef[];
  permissions?: string[];
};

/* ------------------------------------------------------------------ move, trash, restore (T2.06) */

export interface MoveRequest {
  targetFolderId: string;
}

/** A row of `GET /documents?status=trashed&trashedBy=me`. */
export type TrashedDocument = Document & {
  trashedAt: string;
  trashedBy: UserSummary;
  /** Folder the document was trashed from (restore puts it back there). */
  folderPath?: string | null;
};

export interface TrashedDocumentsPage {
  items: TrashedDocument[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ identity admin (T2.05) */

/** CORE: `active` | `disabled` (`PATCH /users/{id} {status}`). */
export type UserStatus = 'active' | 'disabled';

export interface AdminUser {
  id: string;
  displayName: string;
  email: string | null;
  status: UserStatus;
  roles: RoleRef[];
  groups: GroupRef[];
  permissions?: string[];
  lastLoginAt: string | null;
  createdAt?: string;
  deactivatedAt?: string | null;
  rowVersion?: number;
}

export interface AdminUsersPage {
  items: AdminUser[];
  nextCursor: string | null;
}

export interface Role {
  id: string;
  /** Stable key (`admin`, `indexer`, `records-manager`, `auditor`, or a custom key). */
  key: string;
  name: string;
  description: string | null;
  /** System roles cannot be deleted or renamed; their permissions are fixed. */
  system: boolean;
  permissions: string[];
  userCount: number;
  rowVersion?: number;
}

export interface RolesPage {
  items: Role[];
}

export interface CreateRoleRequest {
  key: string;
  name: string;
  description?: string | null;
  permissions: string[];
}

export type UpdateRoleRequest = Partial<Omit<CreateRoleRequest, 'key'>>;

/* ------------------------------------------------------------------ ingest operations (T2.20) */

/** True when the job's last error says a retry may succeed (PIPE: `errors[].retryable`). */
export function isRetryable(job: Pick<IngestJob, 'status' | 'errors'> & { retryable?: boolean }): boolean {
  if (job.status !== 'failed') return false;
  if (typeof job.retryable === 'boolean') return job.retryable;
  return job.errors.at(-1)?.retryable === true;
}

/** Jobs that can still be cancelled. */
export function isCancellable(job: Pick<IngestJob, 'status'>): boolean {
  return job.status === 'queued' || job.status === 'running' || job.status === 'review';
}
