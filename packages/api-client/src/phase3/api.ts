/**
 * Hand-written Phase 3 client: page text (text layer, T3.23), restore a version as new (T3.01), recent and
 * checked-out documents (T3.02), preferences (T3.03). Thin wrappers over `apiFetch`, so integration can swap each
 * one for its generated twin. Shapes and assumptions: docs/planning/phase3-interfaces-ui.md.
 */
import type { Document, DocumentListPage, PageText } from '../generated/model';
import { apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import { newIdempotencyKey, type WithEtag } from '../phase1/api';
import { withDefaultPreferences, type Preferences, type PreferencesPatch, type RecentDocumentsPage } from './types';

const doc = (id: string) => `/api/v1/documents/${encodeURIComponent(id)}`;

/* ------------------------------------------------------------------ page text (T3.23) */

/**
 * `GET /documents/{id}/pages/{n}/text?version=` → `{pageNo, text, words:[{t,x,y,w,h,c?}], confidence, source}`.
 * Word boxes are normalised 0–1 in the unrotated page space of that version. 404 when the page has no text yet.
 */
export function getPageText(documentId: string, pageNo: number, opts: { version?: number } = {}, signal?: AbortSignal) {
  return apiFetch<PageText>({
    url: `${doc(documentId)}/pages/${pageNo}/text`,
    method: 'GET',
    params: { version: opts.version },
    signal,
  });
}
export const pageTextQueryKey = (documentId: string, versionNo: number, pageNo: number) =>
  ['/api/v1/documents', documentId, 'text', versionNo, pageNo] as const;

/* ------------------------------------------------------------------ restore as new version (T3.01) */

/**
 * `POST /documents/{id}/versions/{n}/restore` with `Idempotency-Key` and `If-Match` (the document ETag): a new
 * version with the content of version n (same blob, synchronous). → 201 `Document` (new `currentVersion`) + ETag.
 * 409 `DOCUMENT_LOCKED` (checked out by someone else), 412 `VERSION_CONFLICT`, 403 without `editContent`.
 */
export async function restoreVersion(
  documentId: string,
  versionNo: number,
  opts: { etag: string | null; idempotencyKey?: string; comment?: string },
): Promise<WithEtag<Document>> {
  const { data, headers } = await apiFetchWithHeaders<Document>({
    url: `${doc(documentId)}/versions/${versionNo}/restore`,
    method: 'POST',
    data: opts.comment ? { comment: opts.comment } : {},
    headers: {
      'Idempotency-Key': opts.idempotencyKey ?? newIdempotencyKey(),
      ...(opts.etag ? { 'If-Match': opts.etag } : {}),
    },
  });
  return { data, etag: headers.get('ETag') };
}

/* ------------------------------------------------------------------ home (T3.02) */

/** `GET /me/recent-documents?limit=` → documents the caller viewed, newest first (ACL-filtered, no trashed ones). */
export function listRecentDocuments(params: { limit?: number; cursor?: string } = {}, signal?: AbortSignal) {
  return apiFetch<RecentDocumentsPage>({
    url: '/api/v1/me/recent-documents',
    method: 'GET',
    params: { limit: params.limit ?? 10, cursor: params.cursor },
    signal,
  });
}
export const recentDocumentsQueryKey = ['/api/v1/me/recent-documents'] as const;

/** `GET /documents?checkedOutBy=me` → `DocumentListPage` (rows carry `folderPath` and `lock`). */
export function listCheckedOutByMe(params: { limit?: number; cursor?: string } = {}, signal?: AbortSignal) {
  return apiFetch<DocumentListPage>({
    url: '/api/v1/documents',
    method: 'GET',
    params: { checkedOutBy: 'me', limit: params.limit ?? 50, cursor: params.cursor },
    signal,
  });
}
export const checkedOutByMeQueryKey = ['/api/v1/documents', { checkedOutBy: 'me' }] as const;

/* ------------------------------------------------------------------ preferences (T3.03) */

/** `GET /me/preferences` (missing keys get their defaults). */
export async function getPreferences(signal?: AbortSignal): Promise<Preferences> {
  return withDefaultPreferences(await apiFetch<Partial<Preferences>>({ url: '/api/v1/me/preferences', method: 'GET', signal }));
}
export const preferencesQueryKey = ['/api/v1/me/preferences'] as const;

/** `PATCH /me/preferences` (JSON merge patch) → the full preferences after the change. */
export async function updatePreferences(patch: PreferencesPatch): Promise<Preferences> {
  return withDefaultPreferences(await apiFetch<Partial<Preferences>>({ url: '/api/v1/me/preferences', method: 'PATCH', data: patch }));
}
