/**
 * Hand-written Phase 5 client: search, suggest, saved searches, invitations and the admin folder tree. Thin
 * wrappers over `apiFetch` so integration can swap each one for its generated twin. Assumed shapes:
 * docs/planning/phase5-interfaces-ui.md.
 */
import type { GroupPage } from '../generated/model';
import { apiFetch } from '../http/fetcher';
import type {
  AdminFolder,
  AdminFolderList,
  CreateInvitation,
  CreateSavedSearch,
  InvitedUser,
  SavedSearch,
  SavedSearchPage,
  SearchRequest,
  SearchResultPage,
  SearchSuggestions,
  UpdateSavedSearch,
} from './types';

/* ------------------------------------------------------------------ search (T5.04) */

/** Query string of `GET /search`: q, folderId, sort, cursor, limit and one `f.<key>=<value>` per ticked facet value. */
export function searchParams(req: SearchRequest): URLSearchParams {
  const p = new URLSearchParams();
  p.set('q', req.q);
  if (req.folderId) p.set('folderId', req.folderId);
  for (const [key, values] of Object.entries(req.filters ?? {})) for (const v of values) p.append(`f.${key}`, v);
  if (req.sort && req.sort !== 'relevance') p.set('sort', req.sort);
  if (req.cursor) p.set('cursor', req.cursor);
  p.set('limit', String(req.limit ?? 20));
  return p;
}

/** `GET /search`: ACL-filtered results with highlights, facets and `totalEstimate`. */
export function search(req: SearchRequest, signal?: AbortSignal) {
  return apiFetch<SearchResultPage>({ url: `/api/v1/search?${searchParams(req).toString()}`, method: 'GET', signal });
}

/** `POST /search` with the same request as a JSON body (long queries). Same response. */
export function searchPost(req: SearchRequest, signal?: AbortSignal) {
  return apiFetch<SearchResultPage>({ url: '/api/v1/search', method: 'POST', data: req, signal });
}

export const searchQueryKey = (req: Omit<SearchRequest, 'cursor'>) =>
  ['/api/v1/search', { q: req.q, folderId: req.folderId ?? null, filters: req.filters ?? {}, sort: req.sort ?? 'relevance' }] as const;

/** `GET /search/suggest?q=&limit=`. */
export function suggest(q: string, signal?: AbortSignal) {
  return apiFetch<SearchSuggestions>({ url: '/api/v1/search/suggest', method: 'GET', params: { q, limit: 8 }, signal });
}
export const suggestQueryKey = (q: string) => ['/api/v1/search/suggest', q] as const;

/* ------------------------------------------------------------------ saved searches (T5.05) */

/** `GET /saved-searches`: the caller's own and those shared with them (directly or through a group). */
export function listSavedSearches(signal?: AbortSignal) {
  return apiFetch<SavedSearchPage>({ url: '/api/v1/saved-searches', method: 'GET', params: { limit: 200 }, signal });
}
export const savedSearchesQueryKey = ['/api/v1/saved-searches'] as const;

export function getSavedSearch(id: string, signal?: AbortSignal) {
  return apiFetch<SavedSearch>({ url: `/api/v1/saved-searches/${encodeURIComponent(id)}`, method: 'GET', signal });
}

/** `POST /saved-searches` → 201; 409 `NAME_CONFLICT` when the caller already has one with that name. */
export function createSavedSearch(body: CreateSavedSearch) {
  return apiFetch<SavedSearch>({ url: '/api/v1/saved-searches', method: 'POST', data: body });
}

/** `PATCH /saved-searches/{id}` (owner only): rename and / or replace the share list. */
export function updateSavedSearch(id: string, body: UpdateSavedSearch) {
  return apiFetch<SavedSearch>({ url: `/api/v1/saved-searches/${encodeURIComponent(id)}`, method: 'PATCH', data: body });
}

/** `DELETE /saved-searches/{id}` (owner only) → 204. */
export function deleteSavedSearch(id: string) {
  return apiFetch<void>({ url: `/api/v1/saved-searches/${encodeURIComponent(id)}`, method: 'DELETE' });
}

/* ------------------------------------------------------------------ invitations (T5.07) */

/** `POST /users/invitations` (`admin.users`) → 201 the user (`status: invited`); 409 when the email already exists. */
export function inviteUser(body: CreateInvitation) {
  return apiFetch<InvitedUser>({ url: '/api/v1/users/invitations', method: 'POST', data: body });
}

/** `GET /groups` (`admin.users`): the groups an invitation can add the user to. */
export function listGroupOptions(signal?: AbortSignal) {
  return apiFetch<GroupPage>({ url: '/api/v1/groups', method: 'GET', params: { limit: 200 }, signal });
}
export const groupOptionsQueryKey = ['/api/v1/groups', 'options'] as const;

/* ------------------------------------------------------------------ admin folders (T5.08) */

/** `GET /admin/folders` (`admin.acls`): every folder of the tenant, in tree order, with its permissions summary. */
export function listAdminFolders(signal?: AbortSignal) {
  return apiFetch<AdminFolderList>({ url: '/api/v1/admin/folders', method: 'GET', signal });
}
export const adminFoldersQueryKey = ['/api/v1/admin/folders'] as const;

/**
 * `POST /admin/folders/{id}/take-ownership {reason}` (`admin.acls`): adds an Owner entry for the Administrator role
 * (breaking inheritance when needed); audited with the reason. → 200 the folder; 400 when the reason is blank.
 */
export function takeFolderOwnership(id: string, reason: string) {
  return apiFetch<AdminFolder>({ url: `/api/v1/admin/folders/${encodeURIComponent(id)}/take-ownership`, method: 'POST', data: { reason } });
}
