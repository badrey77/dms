/**
 * Hand-written Phase 2 client: ACLs, principals, effective rights, move / trash / restore, identity admin and
 * ingest operations. Thin wrappers over `apiFetch` so integration can swap each one for its generated twin.
 * Shapes and assumptions: docs/planning/phase2-interfaces.md §12.
 */
import type { Document, Folder, IngestJob, IngestJobPage, ListIngestJobsStatus, RetryIngestJobFromStage } from '../generated/model';
import { apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import { newIdempotencyKey, type WithEtag } from '../phase1/api';
import type { AdminUser, EffectiveRights, PrincipalType, ResourceAcl, Role } from '../generated/model';
import type {
  AdminUsersPage,
  CreateRoleRequest,
  MeWithAccess,
  MoveRequest,
  PrincipalsPage,
  PutAclRequest,
  RolesPage,
  TrashedDocumentsPage,
  UpdateRoleRequest,
  UserStatus,
} from './types';

export type ResourceKind = 'folder' | 'document';
const base = (kind: ResourceKind, id: string) => `/api/v1/${kind === 'folder' ? 'folders' : 'documents'}/${encodeURIComponent(id)}`;
const ifMatch = (etag: string | null | undefined): Record<string, string> => (etag ? { 'If-Match': etag } : {});

/* ------------------------------------------------------------------ me */

/** `GET /me` with roles and permissions (Phase 2). */
export function getMeWithAccess(signal?: AbortSignal) {
  return apiFetch<MeWithAccess>({ url: '/api/v1/me', method: 'GET', signal });
}
export const meQueryKey = ['/api/v1/me', 'access'] as const;

/* ------------------------------------------------------------------ ACL (T2.04) */

/** `GET /{folders|documents}/{id}/acl`, keeping the `ETag` for the PUT. */
export async function getAcl(kind: ResourceKind, id: string, signal?: AbortSignal): Promise<WithEtag<ResourceAcl>> {
  const { data, headers } = await apiFetchWithHeaders<ResourceAcl>({ url: `${base(kind, id)}/acl`, method: 'GET', signal });
  return { data, etag: headers.get('ETag') };
}
export const aclQueryKey = (kind: ResourceKind, id: string) => ['acl', kind, id] as const;

/** `PUT /{folders|documents}/{id}/acl` with `If-Match`; 412 `VERSION_CONFLICT` when someone changed it meanwhile. */
export async function putAcl(kind: ResourceKind, id: string, body: PutAclRequest, etag: string | null): Promise<WithEtag<ResourceAcl>> {
  const { data, headers } = await apiFetchWithHeaders<ResourceAcl>({
    url: `${base(kind, id)}/acl`,
    method: 'PUT',
    data: body,
    headers: ifMatch(etag),
  });
  return { data, etag: headers.get('ETag') };
}

/** `GET /{folders|documents}/{id}/effective-rights` for a principal (default: the caller). */
export function getEffectiveRights(
  kind: ResourceKind,
  id: string,
  principal?: { type: PrincipalType; id: string | null },
  signal?: AbortSignal,
) {
  return apiFetch<EffectiveRights>({
    url: `${base(kind, id)}/effective-rights`,
    method: 'GET',
    params: principal ? { principalType: principal.type, principalId: principal.id ?? undefined } : undefined,
    signal,
  });
}

/** `GET /principals?q=` (users, groups, roles; `everyone` matches its display name). */
export function searchPrincipals(q: string, signal?: AbortSignal) {
  return apiFetch<PrincipalsPage>({ url: '/api/v1/principals', method: 'GET', params: { q, limit: 20 }, signal });
}

/* ------------------------------------------------------------------ move, trash, restore (T2.06) */

/** `POST /{folders|documents}/{id}/move {targetFolderId}` (If-Match when known). */
export function moveItem(kind: ResourceKind, id: string, body: MoveRequest, etag?: string | null) {
  return apiFetch<Document | Folder>({ url: `${base(kind, id)}/move`, method: 'POST', data: body, headers: ifMatch(etag) });
}

/** `DELETE /{folders|documents}/{id}` (If-Match): a document → 200 Document (`trashed`); an empty folder → 204. */
export function trashItem(kind: ResourceKind, id: string, etag?: string | null) {
  return apiFetch<Document | void>({ url: base(kind, id), method: 'DELETE', headers: ifMatch(etag) });
}

/** `POST /documents/{id}/restore` → 200 Document, back in its folder with its previous status. */

/** `GET /documents?status=trashed&trashedBy=me`. */
export function listMyTrash(params: { cursor?: string; limit?: number } = {}, signal?: AbortSignal) {
  return apiFetch<TrashedDocumentsPage>({
    url: '/api/v1/documents',
    method: 'GET',
    params: { status: 'trashed', trashedBy: 'me', limit: params.limit ?? 100, cursor: params.cursor },
    signal,
  });
}
/** Whose trash a list shows: `mine` (what I deleted) or `all` (every trashed document I can read; for `documents.purge`). */
export type TrashScope = 'mine' | 'all';
/** `GET /documents?status=trashed` (`all`) or `…&trashedBy=me` (`mine`). */
export function listTrash(params: { scope: TrashScope; cursor?: string; limit?: number }, signal?: AbortSignal) {
  return apiFetch<TrashedDocumentsPage>({
    url: '/api/v1/documents',
    method: 'GET',
    params: { status: 'trashed', ...(params.scope === 'mine' ? { trashedBy: 'me' } : {}), limit: params.limit ?? 100, cursor: params.cursor },
    signal,
  });
}
/** The cache key of one trash list. */
export const trashScopeQueryKey = (scope: TrashScope) => ['/api/v1/documents', { status: 'trashed', scope }] as const;
/** Prefix of every trash list (invalidate with it). */
export const trashQueryKey = ['/api/v1/documents', { status: 'trashed' }] as const;

/* ------------------------------------------------------------------ identity admin (T2.05) */

/** `GET /users?q=` (`admin.users`). */
export function listAdminUsers(params: { q?: string; status?: UserStatus; cursor?: string; limit?: number } = {}, signal?: AbortSignal) {
  return apiFetch<AdminUsersPage>({ url: '/api/v1/users', method: 'GET', params: { limit: 100, ...params }, signal });
}
export const adminUsersQueryKey = (q = '') => ['/api/v1/users', q] as const;

/** `PATCH /users/{id} {status}`: `disabled` blocks the user at once (403 `ACCOUNT_DISABLED`), `active` restores. */
export function setUserStatus(id: string, status: UserStatus) {
  return apiFetch<AdminUser>({ url: `/api/v1/users/${encodeURIComponent(id)}`, method: 'PATCH', data: { status } });
}

/** `PUT /users/{id}/roles {roleIds}`: the complete role set. */
export function setUserRoles(id: string, roleIds: string[]) {
  return apiFetch<AdminUser>({ url: `/api/v1/users/${encodeURIComponent(id)}/roles`, method: 'PUT', data: { roleIds } });
}

/** `GET /roles` (`admin.users` or `admin.roles`). */
export function listRoles(signal?: AbortSignal) {
  return apiFetch<RolesPage>({ url: '/api/v1/roles', method: 'GET', signal });
}
export const rolesQueryKey = ['/api/v1/roles'] as const;

export function createRole(body: CreateRoleRequest) {
  return apiFetch<Role>({ url: '/api/v1/roles', method: 'POST', data: body });
}

/** System roles: name and description only (permissions → 409). */
export function updateRole(id: string, body: UpdateRoleRequest) {
  return apiFetch<Role>({ url: `/api/v1/roles/${encodeURIComponent(id)}`, method: 'PATCH', data: body });
}

export function deleteRole(id: string) {
  return apiFetch<void>({ url: `/api/v1/roles/${encodeURIComponent(id)}`, method: 'DELETE' });
}

/* ------------------------------------------------------------------ ingest operations (T2.20) */

/** `GET /ingest?submittedBy=me&status=` ("My uploads"). */
export function listMyIngestJobs(params: { status?: ListIngestJobsStatus; cursor?: string; limit?: number } = {}, signal?: AbortSignal) {
  return apiFetch<IngestJobPage>({
    url: '/api/v1/ingest',
    method: 'GET',
    params: { submittedBy: 'me', limit: params.limit ?? 50, status: params.status, cursor: params.cursor },
    signal,
  });
}
export const myIngestJobsQueryKey = (status?: string) => ['/api/v1/ingest', 'mine', status ?? 'all'] as const;

/**
 * `POST /ingest/{id}/retry?fromStage=` → 202 IngestJob (status `queued`). Idempotency-Key is required (a replay
 * returns the first 202); 409 `INGEST_NOT_RETRYABLE` when `job.retryable` is false.
 */
export function retryIngestJob(id: string, opts: { fromStage?: RetryIngestJobFromStage; idempotencyKey?: string } = {}) {
  return apiFetch<IngestJob>({
    url: `/api/v1/ingest/${encodeURIComponent(id)}/retry`,
    method: 'POST',
    params: opts.fromStage ? { fromStage: opts.fromStage } : undefined,
    headers: { 'Idempotency-Key': opts.idempotencyKey ?? newIdempotencyKey() },
  });
}

/** `POST /ingest/{id}/cancel` → 200 IngestJob (`cancelled`; a second cancel answers the same); 409 `INGEST_NOT_CANCELLABLE` once completed. */
export function cancelIngestJob(id: string) {
  return apiFetch<IngestJob>({ url: `/api/v1/ingest/${encodeURIComponent(id)}/cancel`, method: 'POST' });
}
