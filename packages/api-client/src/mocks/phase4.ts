import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  ChangeTemplateRequest,
  CreateLinkRequest,
  CreateTemplateRequest,
  DocumentLink,
  DocumentMetadata,
  FieldType,
  MetadataChange,
  MetadataHistoryEntry,
  MetadataValue,
  MetadataValues,
  Tag,
  Template,
  TemplateField,
  TemplateFieldInput,
  TemplateSummary,
  UpdateTemplateRequest,
} from '../phase4/types';
import { FIELD_TYPES, LINK_TYPES, canMapField, isValidKey } from '../phase4/types';
import { problem } from './common';
import { permissionsOf } from './identity';
import { aclDenied, ctx, docCtx, notFoundDoc, type Ctx, type DocCtx } from './phase1';
import { bumpDoc, etagOf, newId, rightsFor, type MockLink, type MockMetadata, type MockWorld } from './world';

/**
 * Phase 4 mock routes (docs/planning/phase4-interfaces-ui.md): templates CRUD with the D-21 additive check,
 * document metadata (If-Match on the document row version, 422 per field), template change with mapping, tags,
 * links and the audit-derived metadata history. Registered first; resolvers returning `undefined` fall through.
 */

type FieldError = { path: string; code: string; message: string };
const iso = () => new Date().toISOString();

const templatesOf = (w: MockWorld): Map<string, Template> => (w.templates ??= new Map());
const metadataOf = (w: MockWorld): Map<string, MockMetadata> => (w.metadata ??= new Map());
const tagsOf = (w: MockWorld): Map<string, Tag> => (w.tags ??= new Map());
const docTagsOf = (w: MockWorld): Map<string, string[]> => (w.docTags ??= new Map());
const linksOf = (w: MockWorld): Map<string, MockLink> => (w.links ??= new Map());
const historyOf = (w: MockWorld): Map<string, MetadataHistoryEntry[]> => (w.metaHistory ??= new Map());

const invalid = (errors: FieldError[], code = 'VALIDATION_FAILED', title = 'Some values are invalid') =>
  problem(422, code, title, errors.map((e) => e.message).join(' '), { errors });
const needsTemplatesAdmin = () =>
  problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.templates permission.', { permission: 'admin.templates' });
const notFoundTemplate = () => problem(404, 'NOT_FOUND', 'Template not found');

function checkIfMatch(request: Request, version: number): Response | null {
  const header = request.headers.get('If-Match');
  if (!header) return problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required');
  if (header.trim() !== '*' && !header.split(',').some((h) => h.trim() === etagOf(version))) {
    return problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)', 'Someone else changed this item. Reload it and try again.');
  }
  return null;
}

async function jsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ templates */

function usage(world: MockWorld, templateId: string) {
  const docs = [...metadataOf(world).entries()].filter(
    ([docId, m]) => m.templateId === templateId && world.documents.get(docId)?.doc.status !== 'trashed',
  );
  const used = new Set<string>();
  for (const [, m] of docs) for (const [k, v] of Object.entries(m.values)) if (!isEmpty(v)) used.add(k);
  return { count: docs.length, used };
}

function templateBody(world: MockWorld, t: Template): Template {
  const u = usage(world, t.id);
  return { ...t, documentCount: u.count, fields: t.fields.map((f) => ({ ...f, inUse: u.used.has(f.key) })) };
}

function summaryOf(world: MockWorld, t: Template): TemplateSummary {
  return {
    id: t.id,
    key: t.key,
    name: t.name,
    description: t.description,
    status: t.status,
    fieldCount: t.fields.filter((f) => !f.retired).length,
    documentCount: usage(world, t.id).count,
    updatedAt: t.updatedAt,
  };
}

function validRegex(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Shape checks shared by create and update: keys, labels, types, options, regex, min ≤ max. */
function checkFields(fields: TemplateFieldInput[]): FieldError[] {
  const errors: FieldError[] = [];
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    const at = (p: string) => `fields[${i}].${p}`;
    if (!isValidKey(f.key ?? '')) errors.push({ path: at('key'), code: 'INVALID_KEY', message: `Field ${i + 1}: the key must start with a lower-case letter and use letters, digits or _.` });
    else if (seen.has(f.key)) errors.push({ path: at('key'), code: 'DUPLICATE_KEY', message: `Field ${i + 1}: the key "${f.key}" is used twice.` });
    seen.add(f.key);
    if (!f.label?.trim()) errors.push({ path: at('label'), code: 'REQUIRED', message: `Field ${i + 1}: a label is required.` });
    if (!FIELD_TYPES.includes(f.type)) errors.push({ path: at('type'), code: 'INVALID_TYPE', message: `Field ${i + 1}: unknown type.` });
    if (f.type === 'enum' && !(f.validation?.enum ?? []).filter(Boolean).length)
      errors.push({ path: at('validation.enum'), code: 'REQUIRED', message: `Field ${i + 1}: a list needs at least one option.` });
    if (f.validation?.regex && !validRegex(f.validation.regex))
      errors.push({ path: at('validation.regex'), code: 'INVALID_REGEX', message: `Field ${i + 1}: the pattern is not a valid regular expression.` });
    const { min, max } = f.validation ?? {};
    if (min != null && max != null && min > max) errors.push({ path: at('validation.max'), code: 'RANGE', message: `Field ${i + 1}: the maximum is below the minimum.` });
  });
  return errors;
}

function toField(world: MockWorld, f: TemplateFieldInput, sortOrder: number, id?: string): TemplateField {
  const validation = { ...(f.validation ?? {}) };
  if (validation.enum) validation.enum = validation.enum.map((v) => v.trim()).filter(Boolean);
  return {
    id: id ?? newId(world),
    key: f.key,
    label: f.label.trim(),
    type: f.type,
    required: !!f.required,
    multi: (f.type === 'enum' || f.type === 'user') && !!f.multi,
    multiline: f.type === 'text' && !!f.multiline,
    description: f.description?.trim() || null,
    validation,
    sortOrder,
    retired: !!f.retired,
  };
}

/* ------------------------------------------------------------------ metadata */

function isEmpty(v: MetadataValue | undefined): boolean {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Server-side validation of one value against its field (what CORE's validation engine checks). */
function checkValue(f: TemplateField, v: MetadataValue | undefined): string | null {
  if (isEmpty(v)) return f.required ? `${f.label} is required.` : null;
  const list = Array.isArray(v) ? v : [v];
  if (Array.isArray(v) && !f.multi) return `${f.label} takes a single value.`;
  for (const item of list) {
    const msg = checkScalar(f, item);
    if (msg) return msg;
  }
  return null;
}

function checkScalar(f: TemplateField, v: unknown): string | null {
  const { regex, min, max, enum: options } = f.validation;
  switch (f.type as FieldType) {
    case 'text':
    case 'lookup': {
      if (typeof v !== 'string') return `${f.label} must be text.`;
      if (regex && !new RegExp(`^(?:${regex})$`).test(v)) return `${f.label} does not match the expected format (${regex}).`;
      if (min != null && v.length < min) return `${f.label} needs at least ${min} characters.`;
      if (max != null && v.length > max) return `${f.label} allows at most ${max} characters.`;
      return null;
    }
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${f.label} must be a number.`;
      if (min != null && v < min) return `${f.label} must be at least ${min}.`;
      if (max != null && v > max) return `${f.label} must be at most ${max}.`;
      return null;
    }
    case 'money': {
      const m = v as { amount?: unknown; currency?: unknown };
      if (!m || typeof m !== 'object' || typeof m.amount !== 'string' || !/^-?\d+(\.\d{1,4})?$/.test(m.amount)) return `${f.label} must be an amount.`;
      const n = Number(m.amount);
      if (min != null && n < min) return `${f.label} must be at least ${min}.`;
      if (max != null && n > max) return `${f.label} must be at most ${max}.`;
      return null;
    }
    case 'date':
      return typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(v)) ? null : `${f.label} must be a date (YYYY-MM-DD).`;
    case 'datetime':
      return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? null : `${f.label} must be a date and time.`;
    case 'boolean':
      return typeof v === 'boolean' ? null : `${f.label} must be yes or no.`;
    case 'enum':
      return typeof v === 'string' && (options ?? []).includes(v) ? null : `${f.label}: "${String(v)}" is not one of the options.`;
    case 'user': {
      const p = v as { id?: unknown };
      return p && typeof p === 'object' && typeof p.id === 'string' ? null : `${f.label} must be a user.`;
    }
    default:
      return null;
  }
}

function metaOf(world: MockWorld, docId: string): MockMetadata {
  return metadataOf(world).get(docId) ?? { templateId: null, values: {}, updatedAt: world.documents.get(docId)!.doc.createdAt, updatedBy: null };
}

function tagsOfDoc(world: MockWorld, docId: string): Tag[] {
  const tags = tagsOf(world);
  return (docTagsOf(world).get(docId) ?? [])
    .map((id) => tags.get(id))
    .filter((t): t is Tag => !!t)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolves user values' display names (reads show them; writes may send only the id). */
function withNames(world: MockWorld, values: MetadataValues, template: Template | undefined): MetadataValues {
  if (!template) return values;
  const out: MetadataValues = { ...values };
  for (const f of template.fields) {
    if (f.type !== 'user' || isEmpty(out[f.key])) continue;
    const name = (p: unknown) => {
      const id = (p as { id: string }).id;
      return { id, displayName: world.dir.users.find((u) => u.user.id === id)?.user.displayName ?? (p as { displayName?: string }).displayName ?? id };
    };
    const v = out[f.key];
    out[f.key] = Array.isArray(v) ? v.map(name) : name(v);
  }
  return out;
}

function metadataBody(c: DocCtx): DocumentMetadata {
  const m = metaOf(c.world, c.md.doc.id);
  const t = m.templateId ? templatesOf(c.world).get(m.templateId) : undefined;
  return {
    documentId: c.md.doc.id,
    template: t ? { id: t.id, key: t.key, name: t.name, fields: t.fields } : null,
    values: withNames(c.world, m.values, t),
    tags: tagsOfDoc(c.world, c.md.doc.id),
    rowVersion: c.md.rowVersion,
    updatedAt: m.updatedAt,
    updatedBy: m.updatedBy,
  };
}

const metadataResponse = (c: DocCtx) => HttpResponse.json(metadataBody(c), { headers: { ETag: etagOf(c.md.rowVersion) } });

function addHistory(c: DocCtx, action: MetadataHistoryEntry['action'], changes: MetadataChange[]) {
  if (!changes.length) return;
  const h = historyOf(c.world);
  const list = h.get(c.md.doc.id) ?? [];
  list.unshift({ id: newId(c.world), at: iso(), actor: c.user, action, changes });
  h.set(c.md.doc.id, list);
}

const same = (a: MetadataValue | undefined, b: MetadataValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function saveMeta(c: DocCtx, next: Partial<MockMetadata>) {
  const m = metaOf(c.world, c.md.doc.id);
  metadataOf(c.world).set(c.md.doc.id, { ...m, ...next, updatedAt: iso(), updatedBy: c.user });
  bumpDoc(c.md);
}

/** Editing metadata: editMeta, not trashed; a lock held by someone else does not block it (D-22, Q-05). */
function editCtx(request: Request, id: unknown): DocCtx | Response {
  return docCtx(request, id, 'editMeta');
}

/* ------------------------------------------------------------------ links */

function linkBody(world: MockWorld, l: MockLink, selfId: string): DocumentLink | null {
  const otherId = l.fromId === selfId ? l.toId : l.fromId;
  const other = world.documents.get(otherId);
  if (!other || other.doc.status === 'trashed') return null;
  return {
    id: l.id,
    type: l.type,
    direction: l.fromId === selfId ? 'outgoing' : 'incoming',
    document: { id: other.doc.id, name: other.doc.name, mime: other.doc.currentVersion?.mime ?? null },
    createdAt: l.createdAt,
    createdBy: l.createdBy,
  };
}

const canRead = (c: Ctx, docId: string) => rightsFor(c.world, c.me, 'document', docId).includes('readMeta');

const hasPermission = (c: Ctx, p: string) => permissionsOf(c.world.dir, c.me).includes(p);

export const phase4Handlers: HttpHandler[] = [
  /* -------------------------------------------------------------- templates (T4.01) */
  http.get('*/api/v1/templates', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const all = new URL(request.url).searchParams.get('includeRetired') === 'true';
    const items = [...templatesOf(c.world).values()]
      .filter((t) => all || t.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => summaryOf(c.world, t));
    return HttpResponse.json({ items });
  }),

  http.get('*/api/v1/templates/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const t = templatesOf(c.world).get(String(params.id));
    if (!t) return notFoundTemplate();
    return HttpResponse.json(templateBody(c.world, t), { headers: { ETag: etagOf(t.rowVersion) } });
  }),

  http.post('*/api/v1/templates', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.templates')) return needsTemplatesAdmin();
    const body = await jsonBody<CreateTemplateRequest>(request);
    if (!body) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send a JSON object.');
    const errors: FieldError[] = [];
    if (!isValidKey(body.key ?? '')) errors.push({ path: 'key', code: 'INVALID_KEY', message: 'The key must start with a lower-case letter and use letters, digits or _.' });
    if (!body.name?.trim()) errors.push({ path: 'name', code: 'REQUIRED', message: 'A name is required.' });
    errors.push(...checkFields(body.fields ?? []));
    if (errors.length) return invalid(errors);
    if ([...templatesOf(c.world).values()].some((t) => t.key === body.key))
      return problem(409, 'TEMPLATE_KEY_TAKEN', 'A template with this key already exists', `The key "${body.key}" is taken; keys are unique per workspace.`, {
        errors: [{ path: 'key', code: 'TEMPLATE_KEY_TAKEN', message: `The key "${body.key}" is already used.` }],
      });
    const now = iso();
    const t: Template = {
      id: newId(c.world),
      key: body.key,
      name: body.name.trim(),
      description: body.description?.trim() || null,
      status: 'active',
      fields: (body.fields ?? []).map((f, i) => toField(c.world, f, i)),
      documentCount: 0,
      rowVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    templatesOf(c.world).set(t.id, t);
    return HttpResponse.json(templateBody(c.world, t), { status: 201, headers: { ETag: etagOf(t.rowVersion), Location: `/api/v1/templates/${t.id}` } });
  }),

  http.put('*/api/v1/templates/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.templates')) return needsTemplatesAdmin();
    const t = templatesOf(c.world).get(String(params.id));
    if (!t) return notFoundTemplate();
    const pre = checkIfMatch(request, t.rowVersion);
    if (pre) return pre;
    const body = await jsonBody<UpdateTemplateRequest>(request);
    if (!body) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send a JSON object.');
    const errors: FieldError[] = [];
    if (!body.name?.trim()) errors.push({ path: 'name', code: 'REQUIRED', message: 'A name is required.' });
    errors.push(...checkFields(body.fields ?? []));
    if (errors.length) return invalid(errors);
    // D-21: additive only. Existing fields keep key, type and multi; options are never removed; no field disappears.
    const breaking: FieldError[] = [];
    const byId = new Map(t.fields.map((f) => [f.id, f]));
    const kept = new Set<string>();
    body.fields.forEach((f, i) => {
      if (!f.id) return;
      const old = byId.get(f.id);
      if (!old) return breaking.push({ path: `fields[${i}].id`, code: 'UNKNOWN_FIELD', message: `Field ${i + 1} does not belong to this template.` });
      kept.add(f.id);
      if (old.key !== f.key) breaking.push({ path: `fields[${i}].key`, code: 'FIELD_IMMUTABLE', message: `${old.label}: the key cannot change.` });
      if (old.type !== f.type) breaking.push({ path: `fields[${i}].type`, code: 'FIELD_IMMUTABLE', message: `${old.label}: the type cannot change.` });
      if (old.multi !== ((f.type === 'enum' || f.type === 'user') && !!f.multi))
        breaking.push({ path: `fields[${i}].multi`, code: 'FIELD_IMMUTABLE', message: `${old.label}: single / multiple cannot change.` });
      const removed = (old.validation.enum ?? []).filter((o) => !(f.validation?.enum ?? []).includes(o));
      if (removed.length) breaking.push({ path: `fields[${i}].validation.enum`, code: 'OPTION_REMOVED', message: `${old.label}: options cannot be removed (${removed.join(', ')}).` });
    });
    for (const old of t.fields) if (!kept.has(old.id)) breaking.push({ path: 'fields', code: 'FIELD_REMOVED', message: `${old.label} cannot be removed; retire it instead.` });
    if (breaking.length) return invalid(breaking, 'TEMPLATE_CHANGE_NOT_ADDITIVE', 'This change would break existing data');
    t.name = body.name.trim();
    t.description = body.description?.trim() || null;
    t.status = body.status === 'retired' ? 'retired' : 'active';
    t.fields = body.fields.map((f, i) => toField(c.world, f, i, f.id));
    t.rowVersion++;
    t.updatedAt = iso();
    return HttpResponse.json(templateBody(c.world, t), { headers: { ETag: etagOf(t.rowVersion) } });
  }),

  /* -------------------------------------------------------------- metadata (T4.02, T4.05) */
  http.get('*/api/v1/documents/:id/metadata', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    return metadataResponse(c);
  }),

  http.put('*/api/v1/documents/:id/metadata', async ({ request, params }) => {
    const c = editCtx(request, params.id);
    if (c instanceof Response) return c;
    const pre = checkIfMatch(request, c.md.rowVersion);
    if (pre) return pre;
    const body = await jsonBody<{ values?: MetadataValues }>(request);
    if (!body || typeof body.values !== 'object' || body.values === null) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send {values}.');
    const m = metaOf(c.world, c.md.doc.id);
    const t = m.templateId ? templatesOf(c.world).get(m.templateId) : undefined;
    if (!t) return problem(409, 'NO_TEMPLATE', 'The document has no template', 'Choose a template first.');
    const active = t.fields.filter((f) => !f.retired);
    const errors: FieldError[] = [];
    for (const key of Object.keys(body.values)) {
      if (!t.fields.some((f) => f.key === key)) errors.push({ path: `values.${key}`, code: 'UNKNOWN_FIELD', message: `"${key}" is not a field of ${t.name}.` });
    }
    for (const f of active) {
      const msg = checkValue(f, body.values[f.key]);
      if (msg) errors.push({ path: `values.${f.key}`, code: isEmpty(body.values[f.key]) ? 'REQUIRED' : 'INVALID_VALUE', message: msg });
    }
    if (errors.length) return invalid(errors);
    const next: MetadataValues = {};
    // Retired fields keep their stored values (they are not edited any more).
    for (const f of t.fields) {
      const v = f.retired ? m.values[f.key] : body.values[f.key];
      if (!isEmpty(v)) next[f.key] = f.type === 'user' ? (Array.isArray(v) ? v.map((p) => ({ id: (p as { id: string }).id, displayName: '' })) : { id: (v as { id: string }).id, displayName: '' }) : v!;
    }
    const named = withNames(c.world, next, t);
    const before = withNames(c.world, m.values, t);
    const changes = t.fields
      .filter((f) => !same(before[f.key], named[f.key]))
      .map((f) => ({ field: f.key, label: f.label, before: before[f.key] ?? null, after: named[f.key] ?? null }));
    if (changes.length) {
      saveMeta(c, { values: named });
      addHistory(c, 'metadata.updated', changes);
    }
    return metadataResponse(c);
  }),

  http.put('*/api/v1/documents/:id/template', async ({ request, params }) => {
    const c = editCtx(request, params.id);
    if (c instanceof Response) return c;
    const pre = checkIfMatch(request, c.md.rowVersion);
    if (pre) return pre;
    const body = await jsonBody<ChangeTemplateRequest>(request);
    if (!body || body.templateId === undefined) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send {templateId, mapping}.');
    const m = metaOf(c.world, c.md.doc.id);
    const from = m.templateId ? templatesOf(c.world).get(m.templateId) : undefined;
    const to = body.templateId ? templatesOf(c.world).get(body.templateId) : undefined;
    if (body.templateId && (!to || to.status !== 'active')) return problem(422, 'VALIDATION_FAILED', 'Unknown template', undefined, { errors: [{ path: 'templateId', code: 'UNKNOWN_TEMPLATE', message: 'This template does not exist or is retired.' }] });
    const values: MetadataValues = {};
    const errors: FieldError[] = [];
    for (const [newKey, oldKey] of Object.entries(body.mapping ?? {})) {
      const nf = to?.fields.find((f) => f.key === newKey);
      const of = from?.fields.find((f) => f.key === oldKey);
      if (!nf || !of) {
        errors.push({ path: `mapping.${newKey}`, code: 'UNKNOWN_FIELD', message: `Cannot map ${oldKey} to ${newKey}.` });
        continue;
      }
      if (!canMapField(of, nf)) {
        errors.push({ path: `mapping.${newKey}`, code: 'TYPE_MISMATCH', message: `${of.label} (${of.type}) cannot move to ${nf.label} (${nf.type}).` });
        continue;
      }
      const v = m.values[oldKey];
      if (!isEmpty(v)) values[newKey] = nf.multi && !Array.isArray(v) ? [v as never] : v!;
    }
    if (errors.length) return invalid(errors);
    const before = withNames(c.world, m.values, from);
    const changes: MetadataChange[] = [{ field: '$template', label: 'Template', before: from?.name ?? null, after: to?.name ?? null }];
    for (const f of from?.fields ?? []) if (!isEmpty(before[f.key])) changes.push({ field: f.key, label: f.label, before: before[f.key]!, after: null });
    for (const f of to?.fields ?? []) if (!isEmpty(values[f.key])) changes.push({ field: f.key, label: f.label, before: null, after: values[f.key]! });
    saveMeta(c, { templateId: to?.id ?? null, values: withNames(c.world, values, to) });
    addHistory(c, 'template.changed', changes);
    return metadataResponse(c);
  }),

  http.get('*/api/v1/documents/:id/metadata/history', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const all = historyOf(c.world).get(c.md.doc.id) ?? [];
    return HttpResponse.json({ items: all.slice(offset, offset + limit), nextCursor: offset + limit < all.length ? String(offset + limit) : null });
  }),

  /* -------------------------------------------------------------- tags (T4.03) */
  http.get('*/api/v1/tags', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 100);
    const items = [...tagsOf(c.world).values()]
      .filter((t) => t.name.toLowerCase().includes(q))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || (b.usageCount ?? 0) - (a.usageCount ?? 0) || a.name.localeCompare(b.name))
      .slice(0, limit);
    return HttpResponse.json({ items });
  }),

  http.post('*/api/v1/tags', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = await jsonBody<{ name?: string }>(request);
    const name = body?.name?.trim().replace(/\s+/g, ' ') ?? '';
    if (!name || name.length > 64)
      return invalid([{ path: 'name', code: name ? 'TOO_LONG' : 'REQUIRED', message: name ? 'A tag has at most 64 characters.' : 'A tag name is required.' }]);
    const existing = [...tagsOf(c.world).values()].find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) return HttpResponse.json(existing);
    const tag: Tag = { id: newId(c.world), name, usageCount: 0 };
    tagsOf(c.world).set(tag.id, tag);
    return HttpResponse.json(tag, { status: 201 });
  }),

  http.put('*/api/v1/documents/:id/tags', async ({ request, params }) => {
    const c = editCtx(request, params.id);
    if (c instanceof Response) return c;
    const pre = checkIfMatch(request, c.md.rowVersion);
    if (pre) return pre;
    const body = await jsonBody<{ tagIds?: string[] }>(request);
    if (!body || !Array.isArray(body.tagIds)) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Send {tagIds}.');
    const tags = tagsOf(c.world);
    const unknown = body.tagIds.filter((id) => !tags.has(id));
    if (unknown.length) return invalid([{ path: 'tagIds', code: 'UNKNOWN_TAG', message: 'Unknown tag.' }]);
    const before = tagsOfDoc(c.world, c.md.doc.id).map((t) => t.name);
    const ids = [...new Set(body.tagIds)];
    const prev = new Set(docTagsOf(c.world).get(c.md.doc.id) ?? []);
    for (const id of ids) if (!prev.has(id)) tags.get(id)!.usageCount = (tags.get(id)!.usageCount ?? 0) + 1;
    for (const id of prev) if (!ids.includes(id) && tags.get(id)) tags.get(id)!.usageCount = Math.max(0, (tags.get(id)!.usageCount ?? 1) - 1);
    docTagsOf(c.world).set(c.md.doc.id, ids);
    const after = tagsOfDoc(c.world, c.md.doc.id).map((t) => t.name);
    if (!same(before, after)) {
      bumpDoc(c.md);
      addHistory(c, 'tags.changed', [{ field: '$tags', label: 'Tags', before, after }]);
    }
    return metadataResponse(c);
  }),

  /* -------------------------------------------------------------- links (T4.04) */
  http.get('*/api/v1/documents/:id/links', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const self = c.md.doc.id;
    const items = [...linksOf(c.world).values()]
      .filter((l) => l.fromId === self || l.toId === self)
      .filter((l) => canRead(c, l.fromId === self ? l.toId : l.fromId))
      .map((l) => linkBody(c.world, l, self))
      .filter((l): l is DocumentLink => !!l)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return HttpResponse.json({ items });
  }),

  http.post('*/api/v1/documents/:id/links', async ({ request, params }) => {
    const c = editCtx(request, params.id);
    if (c instanceof Response) return c;
    const body = await jsonBody<CreateLinkRequest>(request);
    if (!body || !LINK_TYPES.includes(body.type))
      return invalid([{ path: 'type', code: 'INVALID_TYPE', message: 'Unknown link type.' }]);
    const target = c.world.documents.get(String(body.targetId));
    if (!target || target.doc.status === 'trashed' || !canRead(c, target.doc.id)) return notFoundDoc();
    if (target.doc.id === c.md.doc.id) return invalid([{ path: 'targetId', code: 'SELF_LINK', message: 'A document cannot link to itself.' }]);
    const dup = [...linksOf(c.world).values()].find((l) => l.fromId === c.md.doc.id && l.toId === target.doc.id && l.type === body.type);
    if (dup) return problem(409, 'LINK_EXISTS', 'This link already exists');
    const link: MockLink = { id: newId(c.world), fromId: c.md.doc.id, toId: target.doc.id, type: body.type, createdAt: iso(), createdBy: c.user };
    linksOf(c.world).set(link.id, link);
    addHistory(c, 'link.created', [{ field: '$links', label: 'Links', before: null, after: `${body.type}: ${target.doc.name}` }]);
    return HttpResponse.json(linkBody(c.world, link, c.md.doc.id), { status: 201 });
  }),

  http.delete('*/api/v1/documents/:id/links/:linkId', ({ request, params }) => {
    const c = editCtx(request, params.id);
    if (c instanceof Response) return c;
    const link = linksOf(c.world).get(String(params.linkId));
    const self = c.md.doc.id;
    if (!link || (link.fromId !== self && link.toId !== self)) return problem(404, 'NOT_FOUND', 'Link not found');
    const other = link.fromId === self ? link.toId : link.fromId;
    if (!canRead(c, other)) return aclDenied();
    linksOf(c.world).delete(link.id);
    addHistory(c, 'link.deleted', [{ field: '$links', label: 'Links', before: `${link.type}: ${c.world.documents.get(other)?.doc.name ?? other}`, after: null }]);
    return new HttpResponse(null, { status: 204 });
  }),

  /* -------------------------------------------------------------- name search for the link picker */
  http.get('*/api/v1/documents', ({ request }) => {
    const url = new URL(request.url);
    const q = url.searchParams.get('q');
    if (q === null) return undefined; // trash / checked out lists: Phase 2 and 3 handlers
    const c = ctx(request);
    if (c instanceof Response) return c;
    const needle = q.trim().toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 100);
    const items = [...c.world.documents.values()]
      .filter((md) => md.doc.status !== 'trashed' && md.doc.name.toLowerCase().includes(needle) && canRead(c, md.doc.id))
      .sort((a, b) => a.doc.name.localeCompare(b.doc.name))
      .slice(0, limit)
      .map((md) => ({ id: md.doc.id, name: md.doc.name, mime: md.doc.currentVersion?.mime ?? null, folderPath: c.world.folders.get(md.doc.folderId)?.path ?? '' }));
    return HttpResponse.json({ items });
  }),
];
