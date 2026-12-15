/**
 * Hand-written Phase 4 client (Metadata): templates CRUD (T4.01), document metadata and template change (T4.02),
 * tags (T4.03), links (T4.04), metadata history (T4.05) and the document name search of the link picker. Thin
 * wrappers over `apiFetch` so integration can swap each one for its generated twin. Every assumed path, header and
 * shape: docs/planning/phase4-interfaces-ui.md.
 */
import { apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import type { WithEtag } from '../phase1/api';
import type {
  ChangeTemplateRequest,
  CreateLinkRequest,
  CreateTemplateRequest,
  DocumentLink,
  DocumentLinkList,
  DocumentMetadata,
  DocumentNameHits,
  MetadataHistoryPage,
  PutMetadataRequest,
  PutTagsRequest,
  Tag,
  TagList,
  Template,
  TemplateList,
  UpdateTemplateRequest,
} from './types';

const doc = (id: string) => `/api/v1/documents/${encodeURIComponent(id)}`;
const tpl = (id: string) => `/api/v1/templates/${encodeURIComponent(id)}`;
const ifMatch = (etag: string | null | undefined): Record<string, string> => (etag ? { 'If-Match': etag } : {});

async function withEtag<T>(config: Parameters<typeof apiFetchWithHeaders>[0]): Promise<WithEtag<T>> {
  const { data, headers } = await apiFetchWithHeaders<T>(config);
  return { data, etag: headers.get('ETag') };
}

/* ------------------------------------------------------------------ templates (T4.01) */

/** `GET /templates?includeRetired=` → `{items: TemplateSummary[]}` sorted by name. Any signed-in user (to pick one). */
export function listTemplates(params: { includeRetired?: boolean } = {}, signal?: AbortSignal) {
  return apiFetch<TemplateList>({
    url: '/api/v1/templates',
    method: 'GET',
    params: { includeRetired: params.includeRetired ? 'true' : undefined },
    signal,
  });
}
export const templatesQueryKey = (includeRetired = false) => ['/api/v1/templates', { includeRetired }] as const;

/** `GET /templates/{id}` → `Template` (fields ordered, retired included) + ETag. */
export function getTemplate(id: string, signal?: AbortSignal): Promise<WithEtag<Template>> {
  return withEtag<Template>({ url: tpl(id), method: 'GET', signal });
}
export const templateQueryKey = (id: string) => ['/api/v1/templates', id] as const;

/** `POST /templates` (needs `admin.templates`) → 201 `Template`. 409 `TEMPLATE_KEY_TAKEN`, 422 per field. */
export function createTemplate(body: CreateTemplateRequest): Promise<WithEtag<Template>> {
  return withEtag<Template>({ url: '/api/v1/templates', method: 'POST', data: body });
}

/**
 * `PUT /templates/{id}` (If-Match, `admin.templates`): the whole definition, checked additive (D-21). 412
 * `VERSION_CONFLICT`, 422 `TEMPLATE_CHANGE_NOT_ADDITIVE` / `VALIDATION_FAILED` with `errors[].path` like
 * `fields[2].type`.
 */
export function updateTemplate(id: string, body: UpdateTemplateRequest, etag: string | null): Promise<WithEtag<Template>> {
  return withEtag<Template>({ url: tpl(id), method: 'PUT', data: body, headers: ifMatch(etag) });
}

/* ------------------------------------------------------------------ metadata (T4.02) */

/** `GET /documents/{id}/metadata` → template, values, tags + ETag (the document's row version). */
export function getDocumentMetadata(documentId: string, signal?: AbortSignal): Promise<WithEtag<DocumentMetadata>> {
  return withEtag<DocumentMetadata>({ url: `${doc(documentId)}/metadata`, method: 'GET', signal });
}
export const metadataQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'metadata'] as const;

/**
 * `PUT /documents/{id}/metadata` (If-Match, editMeta) → `DocumentMetadata` + new ETag. 412 `VERSION_CONFLICT`,
 * 422 `VALIDATION_FAILED` with `errors[{path: "values.<key>", code, message}]`, 428 without If-Match.
 */
export function putDocumentMetadata(documentId: string, body: PutMetadataRequest, etag: string | null): Promise<WithEtag<DocumentMetadata>> {
  return withEtag<DocumentMetadata>({ url: `${doc(documentId)}/metadata`, method: 'PUT', data: body, headers: ifMatch(etag) });
}

/** `PUT /documents/{id}/template` (If-Match, editMeta) with the field mapping → `DocumentMetadata` + new ETag. */
export function changeDocumentTemplate(documentId: string, body: ChangeTemplateRequest, etag: string | null): Promise<WithEtag<DocumentMetadata>> {
  return withEtag<DocumentMetadata>({ url: `${doc(documentId)}/template`, method: 'PUT', data: body, headers: ifMatch(etag) });
}

/** `GET /documents/{id}/metadata/history?cursor=&limit=` → audit-derived changes, newest first. */
export function getMetadataHistory(documentId: string, params: { cursor?: string | null; limit?: number } = {}, signal?: AbortSignal) {
  return apiFetch<MetadataHistoryPage>({
    url: `${doc(documentId)}/metadata/history`,
    method: 'GET',
    params: { cursor: params.cursor ?? undefined, limit: params.limit ?? 50 },
    signal,
  });
}
export const metadataHistoryQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'metadata', 'history'] as const;

/* ------------------------------------------------------------------ tags (T4.03) */

/** `GET /tags?q=&limit=` → tags whose name starts with or contains `q` (case-insensitive), most used first. */
export function searchTags(q: string, signal?: AbortSignal) {
  return apiFetch<TagList>({ url: '/api/v1/tags', method: 'GET', params: { q, limit: 20 }, signal });
}
export const tagsQueryKey = (q: string) => ['/api/v1/tags', q] as const;

/** `POST /tags {name}` → 201 `Tag`; an existing name (case-insensitive) answers 200 with that tag. */
export function createTag(name: string) {
  return apiFetch<Tag>({ url: '/api/v1/tags', method: 'POST', data: { name } });
}

/** `PUT /documents/{id}/tags {tagIds}` (If-Match, editMeta) → `DocumentMetadata` + new ETag. */
export function putDocumentTags(documentId: string, body: PutTagsRequest, etag: string | null): Promise<WithEtag<DocumentMetadata>> {
  return withEtag<DocumentMetadata>({ url: `${doc(documentId)}/tags`, method: 'PUT', data: body, headers: ifMatch(etag) });
}

/* ------------------------------------------------------------------ links (T4.04) */

/** `GET /documents/{id}/links` → both directions; links to documents the caller cannot read are left out. */
export function listDocumentLinks(documentId: string, signal?: AbortSignal) {
  return apiFetch<DocumentLinkList>({ url: `${doc(documentId)}/links`, method: 'GET', signal });
}
export const linksQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'links'] as const;

/** `POST /documents/{id}/links {targetId, type}` (editMeta on this one, readMeta on the target) → 201 `DocumentLink`. */
export function createDocumentLink(documentId: string, body: CreateLinkRequest) {
  return apiFetch<DocumentLink>({ url: `${doc(documentId)}/links`, method: 'POST', data: body });
}

/** `DELETE /documents/{id}/links/{linkId}` (editMeta) → 204. */
export function deleteDocumentLink(documentId: string, linkId: string) {
  return apiFetch<void>({ url: `${doc(documentId)}/links/${encodeURIComponent(linkId)}`, method: 'DELETE' });
}

/* ------------------------------------------------------------------ document name search (link picker) */

/**
 * `GET /documents?q=&limit=` → documents whose name contains `q` (case-insensitive, ACL-filtered, not trashed).
 * Stand-in until search (Phase 5): the link picker only needs a name lookup.
 */
export function searchDocumentsByName(q: string, signal?: AbortSignal) {
  return apiFetch<DocumentNameHits>({ url: '/api/v1/documents', method: 'GET', params: { q, limit: 20 }, signal });
}

/* ------------------------------------------------------------------ 422 field errors */

/**
 * The field key a 422 `errors[].path` points at: `values.invoiceNo`, `/values/invoiceNo`, `values[invoiceNo]`,
 * `values.amount.amount` and a bare `invoiceNo` all give `invoiceNo`. Null when the path is not about a value.
 */
export function fieldKeyOfPath(path: string, keys: readonly string[]): string | null {
  const parts = path
    .replace(/\[["']?([^\]"']+)["']?\]/g, '.$1')
    .split(/[./]/)
    .filter(Boolean);
  const i = parts.indexOf('values');
  const candidate = i >= 0 ? parts[i + 1] : parts[0];
  return candidate !== undefined && keys.includes(candidate) ? candidate : null;
}
