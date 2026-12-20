/**
 * Phase 3 client: page text (text layer, T3.23), ranged PDF sources (T3.23), restore a version as new (T3.01),
 * recent and checked-out documents (T3.02), preferences (T3.03). Thin wrappers over `apiFetch` typed with the
 * generated model; they add what the generated endpoints lack (AbortSignal-first signatures, response ETags, an
 * Idempotency-Key per call, defaults for partial preferences). Contract: docs/planning/phase3-interfaces.md.
 */
import type { Document, DocumentListPage, PageText, Preferences, PreferencesPatch, RecentDocumentsPage, RestoreVersionDto } from '../generated/model';
import { apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import { newIdempotencyKey, type ContentVariant, type WithEtag } from '../phase1/api';
import { withDefaultPreferences } from './types';

const doc = (id: string) => `/api/v1/documents/${encodeURIComponent(id)}`;

/* ------------------------------------------------------------------ PDF source for pdf.js (T3.23) */

/**
 * `GET /documents/{id}/renditions/normalized_pdf?version=`: the version as a PDF, streamed with `Range` (206/416).
 * For a PDF it is the original; for an image (TIFF, JPEG, PNG) the PDF that `normalize` converted it to, so pdf.js
 * can show every document. 404 when the version has none (the viewer then falls back to page images).
 */
export function normalizedPdfUrl(documentId: string, opts: { version?: number; variant?: ContentVariant } = {}): string {
  const q = new URLSearchParams();
  if (opts.version !== undefined) q.set('version', String(opts.version));
  if (opts.variant === 'redacted') q.set('redacted', 'true');
  const s = q.toString();
  return `${doc(documentId)}/renditions/normalized_pdf${s ? `?${s}` : ''}`;
}

/* ------------------------------------------------------------------ page text (T3.23) */

/**
 * `GET /documents/{id}/pages/{n}/text?version=` → `PageText {pageNo, text, words:[{t,x,y,w,h,c?}], confidence,
 * source, truncated}`. Word boxes are fractions of the displayed page (`/Rotate` applied). A page without text
 * answers 200 with `text: ""`; 404 = past the last page or an unknown version; 503 = still processing. Versions
 * from before Phase 3 are extracted on the first request. Counts as a view (recent documents).
 */
export function getPageText(documentId: string, pageNo: number, opts: { version?: number; variant?: ContentVariant } = {}, signal?: AbortSignal) {
  return apiFetch<PageText>({
    url: `${doc(documentId)}/pages/${pageNo}/text`,
    method: 'GET',
    params: { version: opts.version, redacted: opts.variant === 'redacted' ? 'true' : undefined },
    signal,
  });
}
export const pageTextQueryKey = (documentId: string, versionNo: number, pageNo: number, contentKey?: string) =>
  ['/api/v1/documents', documentId, 'text', versionNo, pageNo, contentKey ?? 'default'] as const;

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
    data: (opts.comment ? { comment: opts.comment } : {}) satisfies RestoreVersionDto,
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

/** `GET /me/preferences` (nested: density, theme, language, dateFormat, viewer{…}, browse{…}). */
export async function getPreferences(signal?: AbortSignal): Promise<Preferences> {
  return withDefaultPreferences(await apiFetch<Preferences>({ url: '/api/v1/me/preferences', method: 'GET', signal }));
}
export const preferencesQueryKey = ['/api/v1/me/preferences'] as const;

/**
 * `PATCH /me/preferences`: a deep partial (nested objects are merged, `null` resets a key to its default, unknown
 * keys → 400) → the full preferences after the change. No If-Match: the data is the caller's own (last write wins).
 */
export async function updatePreferences(patch: PreferencesPatch): Promise<Preferences> {
  return withDefaultPreferences(await apiFetch<Preferences>({ url: '/api/v1/me/preferences', method: 'PATCH', data: patch }));
}

/** Applies a deep-partial preferences patch locally (optimistic updates): the same merge as the server. */
export function mergePreferences(current: Preferences, patch: PreferencesPatch): Preferences {
  return withDefaultPreferences({
    ...current,
    ...patch,
    viewer: { ...current.viewer, ...(patch.viewer ?? {}) },
    browse: { ...current.browse, ...(patch.browse ?? {}) },
  });
}
