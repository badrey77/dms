/**
 * Phase 5 client: search, suggest, saved searches, invitations and the admin folder tree. Calls the API's
 * operations (`searchDocuments`, `suggestSearch`, `listSavedSearches`, `inviteUser`, `listAdminFolders`, …, wire
 * types generated from `openapi.json`) and adapts the answers to the view shapes in `./types` (see `./wire`).
 */
import type {
  AdminFolderTree,
  AdminUser,
  GroupPage,
  Invitation,
  ResourceAcl,
  SavedSearch,
  SavedSearchList,
  SearchResponse,
  SearchSuggestions,
} from '../generated/model';
import { apiFetch } from '../http/fetcher';
import type {
  AdminFolderRow,
  CreateInvitation,
  SavedSearchCreate,
  SavedSearchItem,
  SavedSearchUpdate,
  SearchResultPage,
  SearchState,
  SearchSuggestionList,
} from './types';
import { searchBody, searchQueryParams, toAdminFolderRows, toSavedSearchItem, toSearchPage, toSuggestionList, toWireSavedQuery, toWireShares } from './wire';

/* ------------------------------------------------------------------ search (T5.04) */

/**
 * ACL-filtered results with highlights, facets and `totalEstimate`: `GET /search`, or `POST /search` when the
 * request carries template field filters (the GET form has no parameter for them).
 */
export async function search(req: SearchState, signal?: AbortSignal): Promise<SearchResultPage> {
  const params = searchQueryParams(req);
  const res = params
    ? await apiFetch<SearchResponse>({ url: `/api/v1/search?${params.toString()}`, method: 'GET', signal })
    : await apiFetch<SearchResponse>({ url: '/api/v1/search', method: 'POST', data: searchBody(req), signal });
  return toSearchPage(res, req.filters);
}

export const searchQueryKey = (req: Omit<SearchState, 'cursor'>) =>
  ['/api/v1/search', { q: req.q, folderId: req.folderId ?? null, filters: req.filters ?? {}, sort: req.sort ?? 'relevance' }] as const;

/** `GET /search/suggest?q=&limit=`: documents by name, tags, field keys and values. */
export async function suggest(q: string, signal?: AbortSignal): Promise<SearchSuggestionList> {
  return toSuggestionList(await apiFetch<SearchSuggestions>({ url: '/api/v1/search/suggest', method: 'GET', params: { q, limit: 8 }, signal }));
}
export const suggestQueryKey = (q: string) => ['/api/v1/search/suggest', q] as const;

/* ------------------------------------------------------------------ saved searches (T5.05) */

/** `GET /saved-searches`: the caller's own and those shared with them (directly or through a group), by name. */
export async function listSavedSearches(signal?: AbortSignal): Promise<{ items: SavedSearchItem[] }> {
  const res = await apiFetch<SavedSearchList>({ url: '/api/v1/saved-searches', method: 'GET', signal });
  return { items: res.items.map(toSavedSearchItem) };
}
export const savedSearchesQueryKey = ['/api/v1/saved-searches'] as const;

/** `POST /saved-searches` → 201; 409 `NAME_CONFLICT` when the caller already has one with that name. */
export async function createSavedSearch(body: SavedSearchCreate): Promise<SavedSearchItem> {
  const data = { name: body.name, query: toWireSavedQuery(body.query), ...(body.sharedWith ? { sharedWith: toWireShares(body.sharedWith) } : {}) };
  return toSavedSearchItem(await apiFetch<SavedSearch>({ url: '/api/v1/saved-searches', method: 'POST', data }));
}

/** `PATCH /saved-searches/{id}` (owner only, else 403): rename and / or replace the share list. */
export async function updateSavedSearch(id: string, body: SavedSearchUpdate): Promise<SavedSearchItem> {
  const data = { ...(body.name !== undefined ? { name: body.name } : {}), ...(body.sharedWith ? { sharedWith: toWireShares(body.sharedWith) } : {}) };
  return toSavedSearchItem(await apiFetch<SavedSearch>({ url: `/api/v1/saved-searches/${encodeURIComponent(id)}`, method: 'PATCH', data }));
}

/** `DELETE /saved-searches/{id}` (owner only) → 204. */
export function deleteSavedSearch(id: string) {
  return apiFetch<void>({ url: `/api/v1/saved-searches/${encodeURIComponent(id)}`, method: 'DELETE' });
}

/* ------------------------------------------------------------------ invitations (T5.07) */

/**
 * `POST /users/invitations` (`admin.users`) → 201 with the pre-provisioned user (status active; the identity
 * provider sends the "set your password" email). 409 `EMAIL_TAKEN`; 422 `EXTERNAL_IDP_MANAGED` when the
 * workspace's users come from an external identity provider.
 */
export async function inviteUser(body: CreateInvitation): Promise<AdminUser> {
  const data = { email: body.email, ...(body.displayName ? { displayName: body.displayName } : {}), roleIds: body.roleIds, groupIds: body.groupIds };
  return (await apiFetch<Invitation>({ url: '/api/v1/users/invitations', method: 'POST', data })).user;
}

/** `GET /groups` (`admin.users`): the groups an invitation can add the user to. */
export function listGroupOptions(signal?: AbortSignal) {
  return apiFetch<GroupPage>({ url: '/api/v1/groups', method: 'GET', params: { limit: 200 }, signal });
}
export const groupOptionsQueryKey = ['/api/v1/groups', 'options'] as const;

/* ------------------------------------------------------------------ admin folders (T5.08) */

/** `GET /admin/folders` (`admin.acls`): every folder of the tenant, in tree order, with its permissions summary. */
export async function listAdminFolders(signal?: AbortSignal): Promise<{ items: AdminFolderRow[]; truncated: boolean }> {
  const tree = await apiFetch<AdminFolderTree>({ url: '/api/v1/admin/folders', method: 'GET', signal });
  return { items: toAdminFolderRows(tree), truncated: tree.truncated };
}
export const adminFoldersQueryKey = ['/api/v1/admin/folders'] as const;

/**
 * `POST /admin/folders/{id}/take-ownership {reason}` (`admin.acls`): gives the Administrator role Owner (copying
 * the ACL when it is inherited or shared); audited `folder.ownership_taken` (high) with the reason. → 200 the
 * folder's ACL; 400 when the reason is blank or shorter than 3 characters.
 */
export function takeFolderOwnership(id: string, reason: string) {
  return apiFetch<ResourceAcl>({ url: `/api/v1/admin/folders/${encodeURIComponent(id)}/take-ownership`, method: 'POST', data: { reason } });
}
