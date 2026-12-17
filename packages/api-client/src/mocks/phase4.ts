import {
  KEY_RE,
  checkFieldDefinition,
  normalizeFieldValue,
  sameValue,
  suggestKey,
  validateMetadata,
  type FieldDef,
  type MetadataValue,
} from '@dms/domain/metadata';
import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  ChangeTemplate,
  CreateDocumentLink,
  CreateTemplate,
  CreateTemplateField,
  DocumentLink,
  DocumentMetadata,
  FieldValue,
  MetadataChange,
  MetadataHistoryEntry,
  Tag,
  Template,
  TemplateField,
  TemplateSummary,
  UpdateTemplate,
  UpdateTemplateField,
} from '../generated/model';
import { LINK_TYPES } from '../phase4/types';
import { problem } from './common';
import { permissionsOf } from './identity';
import { ctx, docCtx, notFoundDoc, type Ctx, type DocCtx } from './phase1';
import { listItem } from './phase3';
import { etagOf, newId, rightsFor, type MockLink, type MockMetadata, type MockWorld } from './world';

/**
 * Phase 4 mock routes, speaking CORE's contract (docs/planning/phase4-interfaces.md §2–§9): templates with the
 * per-field operations and the D-21 rules (409 once a field is in use), document metadata (ETag = metadataVersion,
 * 422 `METADATA_INVALID` from `@dms/domain/metadata`, the same validator as the server), template change with the
 * old → new mapping, tags by name, links, and the audit-derived history. Registered first; resolvers returning
 * `undefined` fall through.
 */

type PathError = { path: string; code?: string; field?: string; message: string };
const iso = () => new Date().toISOString();

const templatesOf = (w: MockWorld): Map<string, Template> => (w.templates ??= new Map());
const metadataOf = (w: MockWorld): Map<string, MockMetadata> => (w.metadata ??= new Map());
const tagsOf = (w: MockWorld): Map<string, Tag> => (w.tags ??= new Map());
const docTagsOf = (w: MockWorld): Map<string, string[]> => (w.docTags ??= new Map());
const linksOf = (w: MockWorld): Map<string, MockLink> => (w.links ??= new Map());
const historyOf = (w: MockWorld): Map<string, MetadataHistoryEntry[]> => (w.metaHistory ??= new Map());

const badRequest = (errors: PathError[], detail = 'Some values are invalid') =>
  problem(400, 'VALIDATION_FAILED', 'The request is invalid', `${detail}: ${errors.map((e) => e.message).join('; ')}`, { errors });
const needsTemplatesAdmin = () =>
  problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.templates permission.', { permission: 'admin.templates' });
const notFoundTemplate = () => problem(404, 'NOT_FOUND', 'Template not found');
const conflict = (detail: string, code = 'CONFLICT') => problem(409, code, 'Conflict', detail);

function checkIfMatch(request: Request, version: number): Response | null {
  const header = request.headers.get('If-Match');
  if (!header) return problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required');
  if (header.trim() !== '*' && !header.split(',').some((h) => h.trim() === etagOf(version))) {
    return problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)', 'Someone else changed this item. Reload it and try again.', {
      currentRowVersion: version,
    });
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

const hasPermission = (c: Ctx, p: string) => permissionsOf(c.world.dir, c.me).includes(p);
const canRead = (c: Ctx, docId: string) => rightsFor(c.world, c.me, 'document', docId).includes('readMeta');
const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

/* ------------------------------------------------------------------ templates (T4.01) */

/** Field keys holding a value in some (not trashed) document. */
function usage(world: MockWorld, templateId: string) {
  const docs = [...metadataOf(world).entries()].filter(([docId, m]) => m.templateId === templateId && world.documents.get(docId)?.doc.status !== 'trashed');
  const used = new Set<string>();
  for (const [, m] of docs) for (const [k, v] of Object.entries(m.values)) if (!isEmpty(v)) used.add(k);
  return { count: docs.length, used };
}

function templateBody(world: MockWorld, t: Template): Template {
  const u = usage(world, t.id);
  return { ...t, inUse: u.count > 0, fields: [...t.fields].sort((a, b) => a.position - b.position).map((f) => ({ ...f, inUse: u.used.has(f.key) })) };
}

const templateResponse = (world: MockWorld, t: Template, status = 200) =>
  HttpResponse.json(templateBody(world, t), { status, headers: { ETag: etagOf(t.rowVersion), ...(status === 201 ? { Location: `/api/v1/templates/${t.id}` } : {}) } });

function summaryOf(t: Template): TemplateSummary {
  return {
    id: t.id,
    key: t.key,
    name: t.name,
    description: t.description,
    docType: t.docType,
    status: t.status,
    fieldCount: t.fields.filter((f) => !f.retired).length,
    updatedAt: t.updatedAt,
  };
}

/** A new field from `CreateTemplateField`, or the definition problems (paths relative to the field). */
function newField(world: MockWorld, f: CreateTemplateField, position: number): TemplateField | PathError[] {
  const key = f.key ?? suggestKey(f.label ?? '');
  const errors: PathError[] = [];
  if (!f.label?.trim()) errors.push({ path: 'label', message: 'A label is required' });
  errors.push(...checkFieldDefinition({ key, type: f.type, multi: !!f.multi, validation: f.validation ?? {}, defaultValue: f.defaultValue }));
  if (errors.length) return errors;
  return {
    id: newId(world),
    key,
    label: f.label.trim(),
    type: f.type,
    required: !!f.required,
    multi: !!f.multi,
    validation: f.validation ?? {},
    defaultValue: f.defaultValue ?? null,
    help: f.help?.trim() || null,
    searchable: f.searchable ?? true,
    position,
    retired: false,
    inUse: false,
    extractionHints: f.extractionHints ?? null,
  };
}

function renumber(fields: TemplateField[]): TemplateField[] {
  return fields.map((f, i) => ({ ...f, position: i }));
}

function touch(t: Template) {
  t.rowVersion++;
  t.updatedAt = iso();
}

/** Template route context: admin.templates, the template, and its If-Match. */
function adminTemplate(request: Request, id: unknown, needsIfMatch = true): { c: Ctx; t: Template } | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  if (!hasPermission(c, 'admin.templates')) return needsTemplatesAdmin();
  const t = templatesOf(c.world).get(String(id));
  if (!t) return notFoundTemplate();
  if (needsIfMatch) {
    const pre = checkIfMatch(request, t.rowVersion);
    if (pre) return pre;
  }
  return { c, t };
}

/* ------------------------------------------------------------------ metadata (T4.02) */

function metaOf(world: MockWorld, docId: string): MockMetadata {
  return metadataOf(world).get(docId) ?? { templateId: null, values: {}, metadataVersion: 1, updatedAt: null, updatedBy: null };
}

const fieldDefs = (t: Template | undefined): FieldDef[] => (t?.fields ?? []).map((f) => ({ ...f, validation: f.validation as FieldDef['validation'] }));

function userIdsOf(t: Template | undefined, values: Record<string, FieldValue>): string[] {
  const out: string[] = [];
  for (const f of t?.fields ?? []) {
    if (f.type !== 'user') continue;
    const v = values[f.key];
    for (const x of Array.isArray(v) ? v : v != null ? [v] : []) if (typeof x === 'string') out.push(x);
  }
  return out;
}

function userSummaries(world: MockWorld, ids: string[]) {
  return [...new Set(ids)].map((id) => world.dir.users.find((u) => u.user.id === id)?.user).filter((u): u is NonNullable<typeof u> => !!u);
}

function tagsOfDoc(world: MockWorld, docId: string): Tag[] {
  const tags = tagsOf(world);
  return (docTagsOf(world).get(docId) ?? [])
    .map((id) => tags.get(id))
    .filter((t): t is Tag => !!t)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function metadataBody(world: MockWorld, docId: string): DocumentMetadata {
  const m = metaOf(world, docId);
  const t = m.templateId ? templatesOf(world).get(m.templateId) : undefined;
  const values: Record<string, FieldValue> = {};
  for (const f of t?.fields ?? []) if (!f.retired || !isEmpty(m.values[f.key])) values[f.key] = m.values[f.key] ?? null;
  return {
    documentId: docId,
    template: t ? { id: t.id, key: t.key, name: t.name, status: t.status } : null,
    values,
    provenance: Object.fromEntries(
      Object.entries(values)
        .filter(([, v]) => !isEmpty(v))
        .map(([k]) => [k, m.provenance?.[k] ?? { source: 'user' as const, confidence: null }]),
    ),
    tags: tagsOfDoc(world, docId),
    users: userSummaries(world, userIdsOf(t, values)),
    updatedAt: m.updatedAt,
    updatedBy: m.updatedBy,
    metadataVersion: m.metadataVersion,
  };
}

const metadataResponse = (c: DocCtx) => {
  const body = metadataBody(c.world, c.md.doc.id);
  return HttpResponse.json(body, { headers: { ETag: etagOf(body.metadataVersion) } });
};

function addHistory(c: DocCtx, action: MetadataHistoryEntry['action'], changes: MetadataChange[]) {
  const h = historyOf(c.world);
  const list = h.get(c.md.doc.id) ?? [];
  list.unshift({ id: newId(c.world), occurredAt: iso(), actor: c.user, action, changes });
  h.set(c.md.doc.id, list);
}

function saveMeta(c: DocCtx, next: Partial<MockMetadata>) {
  const m = metaOf(c.world, c.md.doc.id);
  metadataOf(c.world).set(c.md.doc.id, { ...m, ...next, metadataVersion: m.metadataVersion + 1, updatedAt: iso(), updatedBy: c.user });
}

const metadataInvalid = (errors: { field: string; code: string; message: string }[]) =>
  problem(422, 'METADATA_INVALID', 'Some values are invalid', errors.map((e) => e.message).join('; '), {
    errors: errors.map((e) => ({ path: `values.${e.field}`, field: e.field, code: e.code, message: e.message })),
  });

/** Unknown user ids in `user` values (CORE: `unknown_user`). */
function unknownUsers(world: MockWorld, t: Template | undefined, values: Record<string, FieldValue>) {
  const known = new Set(world.dir.users.map((u) => u.user.id));
  return (t?.fields ?? [])
    .filter((f) => f.type === 'user' && userIdsOf({ ...t!, fields: [f] }, values).some((id) => !known.has(id)))
    .map((f) => ({ field: f.key, code: 'unknown_user', message: `${f.label}: unknown user` }));
}

/* ------------------------------------------------------------------ links (T4.04) */

function linkBody(c: Ctx, l: MockLink, selfId: string): DocumentLink | null {
  const otherId = l.fromId === selfId ? l.toId : l.fromId;
  const other = c.world.documents.get(otherId);
  if (!other || other.doc.status === 'trashed' || !canRead(c, otherId)) return null;
  return {
    id: l.id,
    type: l.type,
    direction: l.fromId === selfId ? 'outgoing' : 'incoming',
    document: {
      id: other.doc.id,
      name: other.doc.name,
      status: other.doc.status,
      mime: other.doc.currentVersion?.mime ?? null,
      folderId: other.doc.folderId,
      rights: rightsFor(c.world, c.me, 'document', other.doc.id),
    },
    createdAt: l.createdAt,
    createdBy: l.createdBy,
  } as DocumentLink;
}

const regexError = (pattern: unknown): string | null => {
  if (typeof pattern !== 'string' || !pattern) return 'A pattern is required';
  try {
    new RegExp(pattern);
    return null;
  } catch {
    return 'This is not a valid regular expression';
  }
};

/** Validation of the Phase 9 template configuration (T9.01): the paths match what CORE reports (`classificationRules.keywords.0.pattern`). */
function checkRules(rules: unknown, hints: unknown): PathError[] {
  const errors: PathError[] = [];
  const r = rules as { threshold?: number; keywords?: Array<{ pattern?: string; kind?: string; weight?: number }>; sources?: Array<{ folderId?: string; origin?: string }> } | null | undefined;
  if (r) {
    if (r.threshold !== undefined && (r.threshold < 0 || r.threshold > 1)) errors.push({ path: 'classificationRules.threshold', message: 'Must be between 0 and 1' });
    (r.keywords ?? []).forEach((k, i) => {
      if (!k.pattern) errors.push({ path: `classificationRules.keywords.${i}.pattern`, message: 'A pattern is required' });
      else if (k.kind === 'regex' && regexError(k.pattern)) errors.push({ path: `classificationRules.keywords.${i}.pattern`, message: regexError(k.pattern)! });
      if (k.weight !== undefined && (k.weight < 0.01 || k.weight > 100)) errors.push({ path: `classificationRules.keywords.${i}.weight`, message: 'Must be between 0.01 and 100' });
    });
    (r.sources ?? []).forEach((s, i) => {
      if (!s.folderId && !s.origin) errors.push({ path: `classificationRules.sources.${i}`, message: 'folderId or origin is required' });
    });
  }
  const h = hints as { minConfidence?: number } | null | undefined;
  if (h && h.minConfidence !== undefined && (h.minConfidence < 0 || h.minConfidence > 1)) errors.push({ path: 'extractionHints.minConfidence', message: 'Must be between 0 and 1' });
  return errors;
}

function checkFieldHints(h: Record<string, unknown>): PathError[] {
  const errors: PathError[] = [];
  const rx = h.regex as { pattern?: string } | undefined;
  if (rx && regexError(rx.pattern)) errors.push({ path: 'extractionHints.regex.pattern', message: regexError(rx.pattern)! });
  const anchor = h.anchor as { text?: string; regex?: boolean } | undefined;
  if (anchor && !anchor.text) errors.push({ path: 'extractionHints.anchor.text', message: 'The label text is required' });
  if (anchor?.regex && anchor.text && regexError(anchor.text)) errors.push({ path: 'extractionHints.anchor.text', message: regexError(anchor.text)! });
  return errors;
}

export const phase4Handlers: HttpHandler[] = [
  /* -------------------------------------------------------------- templates (T4.01) */
  http.get('*/api/v1/templates', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const status = url.searchParams.get('status') ?? 'active';
    if (status !== 'active' && !hasPermission(c, 'admin.templates')) return needsTemplatesAdmin();
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    const items = [...templatesOf(c.world).values()]
      .filter((t) => (status === 'all' || t.status === status) && t.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(summaryOf);
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.get('*/api/v1/templates/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const t = templatesOf(c.world).get(String(params.id));
    if (!t || (t.status === 'draft' && !hasPermission(c, 'admin.templates'))) return notFoundTemplate();
    return templateResponse(c.world, t);
  }),

  http.post('*/api/v1/templates', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.templates')) return needsTemplatesAdmin();
    const body = await jsonBody<CreateTemplate>(request);
    if (!body || typeof body.name !== 'string') return badRequest([{ path: 'name', message: 'A name is required' }]);
    const key = body.key ?? suggestKey(body.name);
    const errors: PathError[] = [];
    if (!body.name.trim()) errors.push({ path: 'name', message: 'A name is required' });
    if (!KEY_RE.test(key)) errors.push({ path: 'key', message: 'Keys are lowercase letters, digits and _, starting with a letter (≤ 63)' });
    const fields: TemplateField[] = [];
    (body.fields ?? []).forEach((f, i) => {
      const r = newField(c.world, f, i);
      if (Array.isArray(r)) errors.push(...r.map((e) => ({ ...e, path: `fields.${i}.${e.path}` })));
      else if (fields.some((x) => x.key === r.key)) errors.push({ path: `fields.${i}.key`, message: `The key "${r.key}" is used twice` });
      else fields.push(r);
    });
    if (errors.length) return badRequest(errors);
    const all = [...templatesOf(c.world).values()];
    if (all.some((t) => t.key === key)) return conflict(`A template with the key "${key}" already exists`, 'NAME_CONFLICT');
    if (all.some((t) => t.name.toLowerCase() === body.name.trim().toLowerCase())) return conflict(`A template named "${body.name.trim()}" already exists`, 'NAME_CONFLICT');
    const now = iso();
    const t: Template = {
      id: newId(c.world),
      key,
      name: body.name.trim(),
      description: body.description?.trim() || null,
      docType: body.docType ?? null,
      status: body.status ?? 'active',
      fields,
      inUse: false,
      classificationRules: body.classificationRules ?? null,
      extractionHints: body.extractionHints ?? null,
      rowVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    templatesOf(c.world).set(t.id, t);
    return templateResponse(c.world, t, 201);
  }),

  http.patch('*/api/v1/templates/:id', async ({ request, params }) => {
    const r = adminTemplate(request, params.id);
    if (r instanceof Response) return r;
    const { c, t } = r;
    const body = await jsonBody<UpdateTemplate>(request);
    if (!body) return badRequest([{ path: '', message: 'Send a JSON object' }]);
    if (body.name !== undefined) {
      if (!body.name.trim()) return badRequest([{ path: 'name', message: 'A name is required' }]);
      if ([...templatesOf(c.world).values()].some((x) => x.id !== t.id && x.name.toLowerCase() === body.name!.trim().toLowerCase()))
        return conflict(`A template named "${body.name.trim()}" already exists`, 'NAME_CONFLICT');
      t.name = body.name.trim();
    }
    if (body.description !== undefined) t.description = body.description?.trim() || null;
    if (body.status !== undefined) {
      if (body.status === 'draft' && usage(c.world, t.id).count > 0) return conflict('A template in use cannot go back to draft');
      t.status = body.status;
    }
    if (body.classificationRules !== undefined || body.extractionHints !== undefined) {
      const errors = checkRules(body.classificationRules, body.extractionHints);
      if (errors.length) return badRequest(errors);
      if (body.classificationRules !== undefined) t.classificationRules = body.classificationRules as Template['classificationRules'];
      if (body.extractionHints !== undefined) t.extractionHints = body.extractionHints as Template['extractionHints'];
    }
    if (body.fieldOrder) {
      const first = body.fieldOrder.map((id) => t.fields.find((f) => f.id === id)).filter((f): f is TemplateField => !!f);
      const rest = [...t.fields].sort((a, b) => a.position - b.position).filter((f) => !first.includes(f));
      t.fields = renumber([...first, ...rest]);
    }
    touch(t);
    return templateResponse(c.world, t);
  }),

  http.delete('*/api/v1/templates/:id', ({ request, params }) => {
    const r = adminTemplate(request, params.id);
    if (r instanceof Response) return r;
    if (usage(r.c.world, r.t.id).count > 0) return conflict('The template is in use; retire it instead');
    templatesOf(r.c.world).delete(r.t.id);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/templates/:id/fields', async ({ request, params }) => {
    const r = adminTemplate(request, params.id);
    if (r instanceof Response) return r;
    const { c, t } = r;
    const body = await jsonBody<CreateTemplateField>(request);
    if (!body) return badRequest([{ path: '', message: 'Send a JSON object' }]);
    const f = newField(c.world, body, t.fields.length);
    if (Array.isArray(f)) return badRequest(f);
    if (t.fields.some((x) => x.key === f.key)) return conflict(`The key "${f.key}" is already used in this template`, 'NAME_CONFLICT');
    const sorted = [...t.fields].sort((a, b) => a.position - b.position);
    const at = body.position !== undefined ? Math.max(0, Math.min(body.position, sorted.length)) : sorted.length;
    sorted.splice(at, 0, f);
    t.fields = renumber(sorted);
    touch(t);
    return templateResponse(c.world, t, 201);
  }),

  http.patch('*/api/v1/templates/:id/fields/:fieldId', async ({ request, params }) => {
    const r = adminTemplate(request, params.id);
    if (r instanceof Response) return r;
    const { c, t } = r;
    const old = t.fields.find((f) => f.id === String(params.fieldId));
    if (!old) return problem(404, 'NOT_FOUND', 'Field not found');
    const body = await jsonBody<UpdateTemplateField>(request);
    if (!body) return badRequest([{ path: '', message: 'Send a JSON object' }]);
    const inUse = usage(c.world, t.id).used.has(old.key);
    const frozen = (['key', 'type', 'multi'] as const).filter((k) => body[k] !== undefined && body[k] !== old[k]);
    if (inUse && frozen.length) return conflict(`${old.label} is in use: its ${frozen.join(', ')} cannot change (retire it and add a new field)`);
    const next: TemplateField = {
      ...old,
      ...Object.fromEntries(Object.entries(body).filter(([k, v]) => v !== undefined && k !== 'position')),
      label: body.label !== undefined ? body.label.trim() : old.label,
      help: body.help !== undefined ? body.help?.trim() || null : old.help,
    } as TemplateField;
    if (!next.label) return badRequest([{ path: 'label', message: 'A label is required' }]);
    const errors = checkFieldDefinition({ key: next.key, type: next.type, multi: next.multi, validation: next.validation as FieldDef['validation'], defaultValue: next.defaultValue });
    if (errors.length) return badRequest(errors);
    if (next.key !== old.key && t.fields.some((x) => x.key === next.key)) return conflict(`The key "${next.key}" is already used in this template`, 'NAME_CONFLICT');
    if (body.extractionHints) {
      const hintErrors = checkFieldHints(body.extractionHints as Record<string, unknown>);
      if (hintErrors.length) return badRequest(hintErrors);
    }
    let fields = t.fields.map((f) => (f.id === old.id ? next : f));
    if (body.position !== undefined) {
      const sorted = [...fields].sort((a, b) => a.position - b.position).filter((f) => f.id !== old.id);
      sorted.splice(Math.max(0, Math.min(body.position, sorted.length)), 0, next);
      fields = renumber(sorted);
    }
    t.fields = fields;
    touch(t);
    return templateResponse(c.world, t);
  }),

  http.delete('*/api/v1/templates/:id/fields/:fieldId', ({ request, params }) => {
    const r = adminTemplate(request, params.id);
    if (r instanceof Response) return r;
    const { c, t } = r;
    const old = t.fields.find((f) => f.id === String(params.fieldId));
    if (!old) return problem(404, 'NOT_FOUND', 'Field not found');
    if (usage(c.world, t.id).used.has(old.key)) return conflict(`${old.label} is in use; retire it instead`);
    t.fields = renumber([...t.fields].sort((a, b) => a.position - b.position).filter((f) => f.id !== old.id));
    touch(t);
    return templateResponse(c.world, t);
  }),

  /* -------------------------------------------------------------- metadata (T4.02, T4.05) */
  http.get('*/api/v1/documents/:id/metadata', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readMeta');
    if (c instanceof Response) return c;
    return metadataResponse(c);
  }),

  http.put('*/api/v1/documents/:id/metadata', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const m = metaOf(c.world, c.md.doc.id);
    const pre = checkIfMatch(request, m.metadataVersion);
    if (pre) return pre;
    const body = await jsonBody<{ values?: Record<string, unknown> }>(request);
    if (!body || typeof body.values !== 'object' || body.values === null) return badRequest([{ path: 'values', message: 'Send {values}' }]);
    const t = m.templateId ? templatesOf(c.world).get(m.templateId) : undefined;
    const result = validateMetadata(fieldDefs(t), body.values);
    const errors = [...result.errors, ...unknownUsers(c.world, t, result.values as Record<string, FieldValue>)];
    if (errors.length) return metadataInvalid(errors);
    const next: Record<string, FieldValue> = {};
    for (const f of t?.fields ?? []) {
      const v = f.retired ? m.values[f.key] : (result.values[f.key] as FieldValue);
      if (!isEmpty(v)) next[f.key] = v!;
    }
    const changes: MetadataChange[] = (t?.fields ?? [])
      .filter((f) => !sameValue((m.values[f.key] ?? null) as MetadataValue, (next[f.key] ?? null) as MetadataValue))
      .map((f) => ({ field: f.key, label: f.label, type: f.type, before: m.values[f.key] ?? null, after: next[f.key] ?? null }));
    if (changes.length) {
      saveMeta(c, { values: next });
      addHistory(c, 'document.metadata_updated', changes);
    }
    return metadataResponse(c);
  }),

  http.put('*/api/v1/documents/:id/template', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const m = metaOf(c.world, c.md.doc.id);
    const pre = checkIfMatch(request, m.metadataVersion);
    if (pre) return pre;
    const body = await jsonBody<ChangeTemplate>(request);
    if (!body || body.templateId === undefined) return badRequest([{ path: 'templateId', message: 'Send {templateId, mapping?}' }]);
    const from = m.templateId ? templatesOf(c.world).get(m.templateId) : undefined;
    const to = body.templateId ? templatesOf(c.world).get(body.templateId) : undefined;
    if (body.templateId && (!to || to.status !== 'active')) return badRequest([{ path: 'templateId', message: 'The template does not exist or is not active' }]);
    const values: Record<string, FieldValue> = {};
    const errors: { field: string; code: string; message: string }[] = [];
    if (from?.id === to?.id) Object.assign(values, m.values);
    else {
      for (const of of from?.fields ?? []) {
        const v = m.values[of.key];
        if (isEmpty(v)) continue;
        const mapped = body.mapping && of.key in body.mapping ? body.mapping[of.key] : to?.fields.find((f) => f.key === of.key && f.type === of.type && !f.retired)?.key;
        const nf = mapped ? to?.fields.find((f) => f.key === mapped && !f.retired) : undefined;
        if (!mapped) continue;
        if (!nf) {
          errors.push({ field: String(mapped), code: 'unknown_field', message: `"${String(mapped)}" is not a field of ${to?.name ?? 'the template'}` });
          continue;
        }
        const r = normalizeFieldValue({ ...nf, validation: nf.validation as FieldDef['validation'] }, v);
        if (r.error) errors.push(r.error);
        else values[nf.key] = r.value as FieldValue;
      }
    }
    for (const nf of to?.fields ?? []) if (isEmpty(values[nf.key]) && !isEmpty(nf.defaultValue)) values[nf.key] = nf.defaultValue;
    if (errors.length) return metadataInvalid(errors);
    const changes: MetadataChange[] = [];
    if (from?.id !== to?.id) changes.push({ field: 'template', label: 'Template', type: null, before: from?.name ?? null, after: to?.name ?? null });
    for (const f of from?.fields ?? []) if (!isEmpty(m.values[f.key]) && from?.id !== to?.id) changes.push({ field: f.key, label: f.label, type: f.type, before: m.values[f.key], after: null });
    for (const f of to?.fields ?? []) if (!isEmpty(values[f.key]) && from?.id !== to?.id) changes.push({ field: f.key, label: f.label, type: f.type, before: null, after: values[f.key] });
    saveMeta(c, { templateId: to?.id ?? null, values });
    c.md.doc.template = to ? { id: to.id, key: to.key, name: to.name, status: to.status } : null;
    if (changes.length) addHistory(c, 'document.template_changed', changes);
    return metadataResponse(c);
  }),

  http.get('*/api/v1/documents/:id/metadata/history', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readMeta');
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const all = historyOf(c.world).get(c.md.doc.id) ?? [];
    const items = all.slice(offset, offset + limit);
    const ids = items.flatMap((e) => e.changes.filter((x) => x.type === 'user').flatMap((x) => [x.before, x.after].flat()).filter((v): v is string => typeof v === 'string'));
    return HttpResponse.json({ items, nextCursor: offset + limit < all.length ? String(offset + limit) : null, users: userSummaries(c.world, ids) });
  }),

  /* -------------------------------------------------------------- tags (T4.03) */
  http.get('*/api/v1/tags', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 20) || 20, 50);
    const items = [...tagsOf(c.world).values()]
      .filter((t) => t.name.toLowerCase().includes(q))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
      .slice(0, limit);
    return HttpResponse.json({ items });
  }),

  http.post('*/api/v1/tags', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = await jsonBody<{ name?: string; color?: string | null }>(request);
    const name = body?.name?.trim() ?? '';
    if (!name || name.length > 64 || name.includes(',')) return badRequest([{ path: 'name', message: 'A tag name has 1–64 characters and no commas' }]);
    const existing = [...tagsOf(c.world).values()].find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) return HttpResponse.json(existing);
    const tag: Tag = { id: newId(c.world), name, color: body?.color ?? null };
    tagsOf(c.world).set(tag.id, tag);
    return HttpResponse.json(tag, { status: 201 });
  }),

  http.put('*/api/v1/documents/:id/tags', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const body = await jsonBody<{ tags?: string[] }>(request);
    if (!body || !Array.isArray(body.tags)) return badRequest([{ path: 'tags', message: 'Send {tags: names}' }]);
    const names = body.tags.map((n) => String(n).trim());
    const bad = names.findIndex((n) => !n || n.length > 64 || n.includes(','));
    if (bad >= 0) return badRequest([{ path: `tags.${bad}`, message: 'A tag name has 1–64 characters and no commas' }]);
    const tags = tagsOf(c.world);
    const ids: string[] = [];
    for (const n of names) {
      let tag = [...tags.values()].find((t) => t.name.toLowerCase() === n.toLowerCase());
      if (!tag) {
        tag = { id: newId(c.world), name: n, color: null };
        tags.set(tag.id, tag);
      }
      if (!ids.includes(tag.id)) ids.push(tag.id);
    }
    const before = tagsOfDoc(c.world, c.md.doc.id).map((t) => t.name);
    docTagsOf(c.world).set(c.md.doc.id, ids);
    const after = tagsOfDoc(c.world, c.md.doc.id).map((t) => t.name);
    if (JSON.stringify(before) !== JSON.stringify(after)) addHistory(c, 'document.tags_changed', [{ field: 'tags', label: 'Tags', type: null, before, after }]);
    return HttpResponse.json({ tags: tagsOfDoc(c.world, c.md.doc.id) });
  }),

  /* -------------------------------------------------------------- links (T4.04) */
  http.get('*/api/v1/documents/:id/links', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readMeta');
    if (c instanceof Response) return c;
    const self = c.md.doc.id;
    const items = [...linksOf(c.world).values()]
      .filter((l) => l.fromId === self || l.toId === self)
      .map((l) => linkBody(c, l, self))
      .filter((l): l is DocumentLink => !!l)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return HttpResponse.json({ items });
  }),

  http.post('*/api/v1/documents/:id/links', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const body = await jsonBody<CreateDocumentLink>(request);
    if (!body || !(LINK_TYPES as readonly string[]).includes(body.type)) return badRequest([{ path: 'type', message: 'Unknown link type' }]);
    if (body.targetId === c.md.doc.id) return badRequest([{ path: 'targetId', message: 'A document cannot link to itself' }]);
    const target = c.world.documents.get(String(body.targetId));
    if (!target || target.doc.status === 'trashed' || !canRead(c, target.doc.id)) return notFoundDoc();
    const self = c.md.doc.id;
    const dup = [...linksOf(c.world).values()].find(
      (l) => l.type === body.type && ((l.fromId === self && l.toId === target.doc.id) || (body.type === 'related' && l.fromId === target.doc.id && l.toId === self)),
    );
    if (dup) return conflict('These documents are already linked this way');
    const link: MockLink = { id: newId(c.world), fromId: self, toId: target.doc.id, type: body.type, createdAt: iso(), createdBy: c.user };
    linksOf(c.world).set(link.id, link);
    addHistory(c, 'document.link_added', [{ field: 'links', label: 'Links', type: null, before: null, after: `${link.type}: ${target.doc.name}` }]);
    return HttpResponse.json(linkBody(c, link, self), { status: 201 });
  }),

  http.delete('*/api/v1/documents/:id/links/:linkId', ({ request, params }) => {
    const c = docCtx(request, params.id, 'editMeta');
    if (c instanceof Response) return c;
    const link = linksOf(c.world).get(String(params.linkId));
    const self = c.md.doc.id;
    if (!link || (link.fromId !== self && link.toId !== self) || !canRead(c, link.fromId === self ? link.toId : link.fromId))
      return problem(404, 'NOT_FOUND', 'Link not found');
    linksOf(c.world).delete(link.id);
    const other = c.world.documents.get(link.fromId === self ? link.toId : link.fromId);
    addHistory(c, 'document.link_removed', [{ field: 'links', label: 'Links', type: null, before: `${link.type}: ${other?.doc.name ?? ''}`, after: null }]);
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
      .map((md) => listItem(c.world, md, rightsFor(c.world, c.me, 'document', md.doc.id)));
    return HttpResponse.json({ items, nextCursor: null });
  }),
];

