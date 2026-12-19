/**
 * Phase 4 client (Metadata) over CORE's contract (docs/planning/phase4-interfaces.md): thin wrappers that read
 * ETags and convert between the wire shapes (generated model) and the form's view model (`./types`). Endpoints that
 * need no conversion (links `listDocumentLinks` / `createDocumentLink` / `deleteDocumentLink`, `listTags`,
 * `listTemplates`) are used straight from the generated client.
 */
import type {
  ChangeTemplate,
  CreateTemplateField,
  DocumentListPage,
  DocumentMetadata,
  DocumentTags,
  MetadataHistoryPage,
  Tag,
  TagList,
  Template,
  TemplateListPage,
  UpdateTemplateField,
} from '../generated/model';
import { ApiError, apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import type { WithEtag } from '../phase1/api';
import {
  toFieldType,
  toFormTemplate,
  toFormValue,
  toFormValues,
  toWireType,
  toWireValidation,
  toWireValues,
  type CreateTemplateRequest,
  type DocumentNameHits,
  type FormField,
  type FormTemplate,
  type FormValues,
  type HistoryPage,
  type MetadataView,
  type TemplateFieldInput,
  type UpdateTemplateRequest,
} from './types';

const doc = (id: string) => `/api/v1/documents/${encodeURIComponent(id)}`;
const tpl = (id: string) => `/api/v1/templates/${encodeURIComponent(id)}`;
const ifMatch = (etag: string | null | undefined): Record<string, string> => (etag ? { 'If-Match': etag } : {});

async function withEtag<T>(config: Parameters<typeof apiFetchWithHeaders>[0]): Promise<WithEtag<T>> {
  const { data, headers } = await apiFetchWithHeaders<T>(config);
  return { data, etag: headers.get('ETag') };
}

const asForm = (r: WithEtag<Template>): WithEtag<FormTemplate> => ({ data: toFormTemplate(r.data), etag: r.etag });

/* ------------------------------------------------------------------ templates (T4.01) */

/** `GET /templates?status=` (by name). Without `includeRetired`: active ones (any signed-in user, for the picker). */
export function listTemplateSummaries(params: { includeRetired?: boolean } = {}, signal?: AbortSignal) {
  return apiFetch<TemplateListPage>({
    url: '/api/v1/templates',
    method: 'GET',
    params: { status: params.includeRetired ? 'all' : 'active', limit: 200 },
    signal,
  });
}
export const templatesQueryKey = (includeRetired = false) => ['/api/v1/templates', { includeRetired }] as const;

/** `GET /templates/{id}` → the template (fields by position, retired included) + ETag. */
export async function loadTemplate(id: string, signal?: AbortSignal): Promise<WithEtag<FormTemplate>> {
  return asForm(await withEtag<Template>({ url: tpl(id), method: 'GET', signal }));
}
export const templateQueryKey = (id: string) => ['/api/v1/templates', id] as const;

function fieldBody(f: TemplateFieldInput): CreateTemplateField {
  return {
    key: f.key,
    label: f.label,
    type: toWireType(f),
    required: f.required,
    multi: f.multi,
    validation: toWireValidation(f),
    help: f.description,
  };
}

/** Field errors of a per-field call (`validation.regex`) re-pathed to the field's index (`fields.2.validation.regex`). */
function atField(e: unknown, index: number): unknown {
  if (e instanceof ApiError && Array.isArray(e.problem.errors)) {
    e.problem.errors = (e.problem.errors as Array<{ path: string }>).map((x) => ({ ...x, path: x.path.startsWith('fields.') ? x.path : `fields.${index}.${x.path}` }));
  }
  return e;
}

/** `POST /templates` (`admin.templates`) → 201 `Template`. 400 per field (`fields.2.validation.regex`), 409 `NAME_CONFLICT`. */
export async function createFormTemplate(body: CreateTemplateRequest): Promise<WithEtag<FormTemplate>> {
  return asForm(
    await withEtag<Template>({
      url: '/api/v1/templates',
      method: 'POST',
      data: { key: body.key, name: body.name, description: body.description, status: 'active', fields: body.fields.map(fieldBody) },
    }),
  );
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The changed properties of a saved field (CORE refuses key / type / multi changes once the field is in use: 409). */
function fieldPatch(old: FormField, f: TemplateFieldInput): UpdateTemplateField {
  const patch: UpdateTemplateField = {};
  if (f.key !== old.key) patch.key = f.key;
  if (toWireType(f) !== toWireType(old)) patch.type = toWireType(f);
  if (f.multi !== old.multi) patch.multi = f.multi;
  if (f.label !== old.label) patch.label = f.label;
  if (f.required !== old.required) patch.required = f.required;
  if ((f.description ?? null) !== (old.description ?? null)) patch.help = f.description;
  if (f.retired !== old.retired) patch.retired = f.retired;
  const v = toWireValidation(f);
  if (!sameJson(v, toWireValidation(old))) patch.validation = v;
  return patch;
}

/**
 * Saves the editor's definition with CORE's additive operations (D-21), each with the template ETag of the previous
 * answer: `PATCH /templates/{id}` (name, description, status), `POST …/fields` (new fields), `PATCH …/fields/{id}`
 * (changed fields, retire / restore), `DELETE …/fields/{id}` (saved fields the editor removed, only when unused),
 * then `PATCH /templates/{id} {fieldOrder}` when the order changed. 412 `VERSION_CONFLICT` when someone else saved
 * first; 409 for a non-additive change; 400 with `errors[].path` like `fields.2.validation.regex`.
 */
export async function saveTemplate(original: FormTemplate, etag: string | null, body: UpdateTemplateRequest): Promise<WithEtag<FormTemplate>> {
  const state: { last: WithEtag<Template> | null; etag: string | null } = { last: null, etag };
  const call = async (config: Parameters<typeof apiFetchWithHeaders>[0]) => {
    const r = await withEtag<Template>({ ...config, headers: ifMatch(state.etag) });
    state.last = r;
    state.etag = r.etag;
    return r;
  };
  const head: Record<string, unknown> = {};
  if (body.name !== original.name) head.name = body.name;
  if ((body.description ?? null) !== (original.description ?? null)) head.description = body.description;
  if (body.status !== original.status) head.status = body.status;
  if (Object.keys(head).length) await call({ url: tpl(original.id), method: 'PATCH', data: head });

  const byId = new Map(original.fields.map((f) => [f.id, f]));
  const kept = new Set(body.fields.filter((f) => f.id).map((f) => f.id!));
  for (const old of original.fields) {
    if (!kept.has(old.id)) await call({ url: `${tpl(original.id)}/fields/${encodeURIComponent(old.id)}`, method: 'DELETE' });
  }
  const ids: string[] = [];
  for (const [i, f] of body.fields.entries()) {
    try {
      if (f.id && byId.has(f.id)) {
        const patch = fieldPatch(byId.get(f.id)!, f);
        if (Object.keys(patch).length) await call({ url: `${tpl(original.id)}/fields/${encodeURIComponent(f.id)}`, method: 'PATCH', data: patch });
        ids.push(f.id);
      } else {
        const r = await call({ url: `${tpl(original.id)}/fields`, method: 'POST', data: fieldBody(f) });
        const added = r.data.fields.find((x) => x.key === f.key);
        if (added) ids.push(added.id);
      }
    } catch (e) {
      throw atField(e, i);
    }
  }
  const order = state.last ? [...state.last.data.fields].sort((a, b) => a.position - b.position).map((f) => f.id) : original.fields.map((f) => f.id);
  if (!sameJson(order, ids)) await call({ url: tpl(original.id), method: 'PATCH', data: { fieldOrder: ids } });
  return state.last ? asForm(state.last) : { data: original, etag };
}

/* ------------------------------------------------------------------ metadata (T4.02) */

/** The metadata with its template's fields (one `GET /templates/{id}` when the document has a template). */
async function view(r: WithEtag<DocumentMetadata>, signal?: AbortSignal): Promise<WithEtag<MetadataView>> {
  const m = r.data;
  const template = m.template ? (await loadTemplate(m.template.id, signal)).data : null;
  const fields = template?.fields ?? [];
  return {
    etag: r.etag,
    data: {
      documentId: m.documentId,
      template: m.template && template ? { ...m.template, fields } : null,
      values: toFormValues(fields, m.values, m.users),
      provenance: m.provenance ?? {},
      tags: m.tags,
      metadataVersion: m.metadataVersion,
      updatedAt: m.updatedAt ?? null,
      updatedBy: m.updatedBy ?? null,
    },
  };
}

/** `GET /documents/{id}/metadata` → template (with fields), values, tags + ETag `W/"<metadataVersion>"`. */
export async function loadMetadata(documentId: string, signal?: AbortSignal): Promise<WithEtag<MetadataView>> {
  return view(await withEtag<DocumentMetadata>({ url: `${doc(documentId)}/metadata`, method: 'GET', signal }), signal);
}
export const metadataQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'metadata'] as const;

/**
 * `PUT /documents/{id}/metadata` (If-Match = the metadata ETag, editMeta): the whole value set. 412
 * `VERSION_CONFLICT`, 422 `METADATA_INVALID` with `errors[{path: "values.<key>", field, code, message}]`.
 */
export async function putDocumentMetadata(documentId: string, body: { values: FormValues }, etag: string | null): Promise<WithEtag<MetadataView>> {
  return view(
    await withEtag<DocumentMetadata>({ url: `${doc(documentId)}/metadata`, method: 'PUT', data: { values: toWireValues(body.values) }, headers: ifMatch(etag) }),
  );
}

/**
 * `PUT /documents/{id}/template` (If-Match = the metadata ETag). `mapping` is the dialog's choice (new key → old key);
 * CORE takes old key → new key, and moves unmapped values to a same-key field, so every other old key is sent as
 * `null` (dropped). `templateId: null` removes the template.
 */
export async function switchDocumentTemplate(
  documentId: string,
  body: { templateId: string | null; mapping: Record<string, string>; fromKeys: readonly string[] },
  etag: string | null,
): Promise<WithEtag<MetadataView>> {
  const mapping: Record<string, string | null> = {};
  for (const k of body.fromKeys) mapping[k] = null;
  for (const [newKey, oldKey] of Object.entries(body.mapping)) mapping[oldKey] = newKey;
  const data: ChangeTemplate = { templateId: body.templateId, mapping };
  return view(await withEtag<DocumentMetadata>({ url: `${doc(documentId)}/template`, method: 'PUT', data, headers: ifMatch(etag) }));
}

/** `GET /documents/{id}/metadata/history?cursor=&limit=` → audit-derived changes, newest first, values in form shapes. */
export async function getMetadataHistory(documentId: string, params: { cursor?: string | null; limit?: number } = {}, signal?: AbortSignal): Promise<HistoryPage> {
  const page = await apiFetch<MetadataHistoryPage>({
    url: `${doc(documentId)}/metadata/history`,
    method: 'GET',
    params: { cursor: params.cursor ?? undefined, limit: params.limit ?? 50 },
    signal,
  });
  return {
    nextCursor: page.nextCursor ?? null,
    items: page.items.map((e) => ({
      id: e.id,
      at: e.occurredAt,
      actor: e.actor ?? null,
      action: e.action,
      changes: e.changes.map((c) => {
        const t = c.type ? toFieldType(c.type).type : null;
        return { field: c.field, label: c.label, type: t, before: toFormValue(t, c.before, page.users), after: toFormValue(t, c.after, page.users) };
      }),
    })),
  };
}
export const metadataHistoryQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'metadata', 'history'] as const;

/* ------------------------------------------------------------------ tags (T4.03) */

/** `GET /tags?q=&limit=20`: names starting with `q` first, then names containing it. */
export function searchTags(q: string, signal?: AbortSignal) {
  return apiFetch<TagList>({ url: '/api/v1/tags', method: 'GET', params: { q: q || undefined, limit: 20 }, signal });
}
export const tagsQueryKey = (q: string) => ['/api/v1/tags', q] as const;

/**
 * `PUT /documents/{id}/tags {tags: names}` (editMeta): the whole set; unknown names are created (an existing name
 * wins, case-insensitive). No If-Match: tags do not touch the metadata ETag.
 */
export async function putDocumentTags(documentId: string, names: readonly string[]): Promise<Tag[]> {
  const r = await apiFetch<DocumentTags>({ url: `${doc(documentId)}/tags`, method: 'PUT', data: { tags: [...names] } });
  return r.tags;
}

/* ------------------------------------------------------------------ links (T4.04) */

export const linksQueryKey = (documentId: string) => ['/api/v1/documents', documentId, 'links'] as const;

/** `GET /documents?q=&limit=20`: readable, not trashed documents whose name contains `q` (the link picker). */
export async function searchDocumentsByName(q: string, signal?: AbortSignal): Promise<DocumentNameHits> {
  const page = await apiFetch<DocumentListPage>({ url: '/api/v1/documents', method: 'GET', params: { q, limit: 20 }, signal });
  return { items: page.items.map((d) => ({ id: d.id, name: d.name, mime: d.mime ?? null, folderPath: d.folderPath })) };
}

/* ------------------------------------------------------------------ 422 field errors */

/**
 * The field key a 422 error points at: its `field` (CORE `METADATA_INVALID`), else its `path` (`values.invoice_no`,
 * `/values/invoice_no`, `values[invoice_no]`, `values.amount.amount`, a bare key). Null when it is not about a value.
 */
export function fieldKeyOfPath(path: string, keys: readonly string[], field?: string): string | null {
  if (field && keys.includes(field)) return field;
  const parts = path
    .replace(/\[["']?([^\]"']+)["']?\]/g, '.$1')
    .split(/[./]/)
    .filter(Boolean);
  const i = parts.indexOf('values');
  const candidate = i >= 0 ? parts[i + 1] : parts[0];
  return candidate !== undefined && keys.includes(candidate) ? candidate : null;
}
