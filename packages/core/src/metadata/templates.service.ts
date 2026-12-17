import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type CreateTemplate,
  type CreateTemplateField,
  type Template,
  type TemplateField,
  type TemplateListPage,
  type TemplateListQuery,
  type TemplateStatus,
  type UpdateTemplate,
  type UpdateTemplateField,
} from '@dms/contracts';
import { assertAutofileConfig } from './autofile-config.js';
import { checkFieldDefinition, suggestKey, type FieldType, type FieldValidation } from '@dms/domain/metadata';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { checkIfMatch } from '../repository/documents.service.js';
import { templateUsedByDocuments } from '../repository/document-metadata-columns.js';
import { fieldsInUse, loadFields, type FieldRow } from './field-values.js';

export interface TemplateResult {
  template: Template;
  etag: number;
}

const NameCursor = z.object({ n: z.string(), id: z.uuid() });
const MAX_FIELDS = 200;

type TemplateRow = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  doc_type: string | null;
  status: string;
  classification_rules: unknown;
  extraction_hints: unknown;
  created_at: Date;
  updated_at: Date;
  row_version: number;
};

const TEMPLATE_COLUMNS = ['id', 'key', 'name', 'description', 'doc_type', 'status', 'classification_rules', 'extraction_hints', 'created_at', 'updated_at', 'row_version'] as const;

/**
 * Templates and fields (T4.01, D-21). Reads: any authenticated user (drafts: `admin.templates` only). Writes:
 * `admin.templates`, If-Match on the template row version. Changes are additive: a field in use keeps its key, type and
 * multi, and is retired rather than deleted; a template in use is retired rather than deleted.
 */
@Injectable()
export class TemplatesService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  private isAdmin(): boolean {
    return this.authz.hasPermission(this.ctx.requirePrincipal(), 'admin.templates');
  }

  async list(q: TemplateListQuery): Promise<TemplateListPage> {
    if (q.status !== 'active') await this.authz.requirePermission('admin.templates', { type: 'template' });
    return this.db.read(async (trx) => {
      let query = trx
        .selectFrom('template as t')
        .select((eb) => [
          't.id',
          't.key',
          't.name',
          't.description',
          't.doc_type',
          't.status',
          't.updated_at',
          eb.fn<string>('lower', [eb.ref('t.name')]).as('sort_key'),
          eb
            .selectFrom('template_field as f')
            .select(sql<number>`count(*)::int`.as('n'))
            .whereRef('f.template_id', '=', 't.id')
            .where('f.retired', '=', false)
            .as('field_count'),
        ])
        .orderBy((eb) => eb.fn('lower', [eb.ref('t.name')]))
        .orderBy('t.id')
        .limit(q.limit + 1);
      if (q.status !== 'all') query = query.where('t.status', '=', q.status);
      if (q.q) query = query.where(sql<SqlBool>`strpos(lower(t.name), lower(${q.q})) > 0`);
      if (q.cursor) {
        const c = decodeCursor(q.cursor, NameCursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        query = query.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('t.name')]), eb.ref('t.id')), '>', eb.tuple(c.n, c.id)));
      }
      const rows = await query.execute();
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        items: page.map((r) => ({
          id: r.id,
          key: r.key,
          name: r.name,
          description: r.description,
          docType: r.doc_type,
          status: r.status as TemplateStatus,
          updatedAt: r.updated_at.toISOString(),
          fieldCount: Number(r.field_count ?? 0),
        })),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ n: last.sort_key, id: last.id }) : null,
      };
    });
  }

  async get(id: string): Promise<TemplateResult> {
    return this.db.read(async (trx) => {
      const row = await this.selectTemplate(trx, id, false);
      if (row.status === 'draft' && !this.isAdmin()) throw new AppError('NOT_FOUND', 'Template not found');
      return this.toResult(trx, row);
    });
  }

  async create(input: CreateTemplate): Promise<TemplateResult> {
    const principal = await this.authz.requirePermission('admin.templates', { type: 'template' });
    assertAutofileConfig({ classificationRules: input.classificationRules, extractionHints: input.extractionHints, fieldHints: input.fields.map((f, i) => ({ path: `fields.${i}.extractionHints`, hints: f.extractionHints })) });
    return this.db.tx(async (trx) => {
      const name = input.name.trim();
      await this.assertNameFree(trx, name, null);
      const key = input.key ?? (await this.freeTemplateKey(trx, suggestKey(name)));
      if (input.key && (await trx.selectFrom('template').select('id').where('key', '=', key).executeTakeFirst())) {
        throw new AppError('NAME_CONFLICT', `A template with key "${key}" already exists`);
      }
      const id = newId();
      await trx
        .insertInto('template')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id,
          key,
          name,
          description: input.description ?? null,
          doc_type: input.docType ?? null,
          status: input.status,
          classification_rules: json(input.classificationRules),
          extraction_hints: json(input.extractionHints),
          created_by: principal.userId,
        })
        .execute();
      const used = new Set<string>();
      for (const [i, f] of input.fields.entries()) {
        const fieldKey = f.key ?? uniqueKey(suggestKey(f.label), used);
        if (used.has(fieldKey)) throw new AppError('NAME_CONFLICT', `Two fields have the key "${fieldKey}"`, { errors: [{ path: `fields.${i}.key`, message: 'Duplicate key' }] });
        used.add(fieldKey);
        validateDefinition({ key: fieldKey, type: f.type, multi: f.multi, validation: f.validation, defaultValue: f.defaultValue }, `fields.${i}.`);
        await insertField(trx, id, fieldKey, f, i);
      }
      await this.audit.record(trx, {
        action: 'template.created',
        resourceType: 'template',
        resourceId: id,
        details: { key, name, status: input.status, fields: input.fields.map((f) => f.label) },
      });
      return this.toResult(trx, await this.selectTemplate(trx, id, false));
    });
  }

  async update(id: string, ifMatch: string | undefined, input: UpdateTemplate): Promise<TemplateResult> {
    await this.authz.requirePermission('admin.templates', { type: 'template', id });
    return this.db.tx(async (trx) => {
      const row = await this.selectTemplate(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'template');
      const set: Record<string, unknown> = {};
      const changed: Record<string, unknown> = {};
      if (input.name !== undefined && input.name !== row.name) {
        await this.assertNameFree(trx, input.name, id);
        set.name = input.name;
        changed.name = { from: row.name, to: input.name };
      }
      if (input.description !== undefined && input.description !== row.description) set.description = changed.description = input.description;
      if (input.docType !== undefined && input.docType !== row.doc_type) set.doc_type = changed.docType = input.docType;
      if (input.status !== undefined && input.status !== row.status) {
        if (input.status === 'draft' && (await this.templateInUse(trx, id))) {
          throw new AppError('CONFLICT', 'A template in use cannot go back to draft');
        }
        set.status = input.status;
        changed.status = { from: row.status, to: input.status };
      }
      assertAutofileConfig({ classificationRules: input.classificationRules, extractionHints: input.extractionHints });
      if (input.classificationRules !== undefined) {
        set.classification_rules = json(input.classificationRules);
        changed.classificationRules = true;
      }
      if (input.extractionHints !== undefined) {
        set.extraction_hints = json(input.extractionHints);
        changed.extractionHints = true;
      }
      if (input.fieldOrder) {
        const fields = await loadFields(trx, id);
        const ids = new Set(fields.map((f) => f.id));
        const listed = [...new Set(input.fieldOrder)];
        const unknown = listed.filter((f) => !ids.has(f));
        if (unknown.length) throw new AppError('VALIDATION_FAILED', 'fieldOrder lists fields of another template', { errors: [{ path: 'fieldOrder', message: `Unknown field ids: ${unknown.join(', ')}` }] });
        const order = [...listed, ...fields.map((f) => f.id).filter((f) => !listed.includes(f))];
        if (order.some((f, i) => fields[i]?.id !== f)) {
          await renumber(trx, order);
          changed.fieldOrder = order.map((f) => fields.find((x) => x.id === f)!.key);
        }
      }
      if (!Object.keys(changed).length) return this.toResult(trx, row);
      await trx
        .updateTable('template')
        .set({ ...set, row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, { action: 'template.updated', resourceType: 'template', resourceId: id, details: { key: row.key, ...changed } });
      return this.toResult(trx, await this.selectTemplate(trx, id, false));
    });
  }

  async remove(id: string, ifMatch: string | undefined): Promise<void> {
    await this.authz.requirePermission('admin.templates', { type: 'template', id });
    await this.db.tx(async (trx) => {
      const row = await this.selectTemplate(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'template');
      if (await this.templateInUse(trx, id)) throw new AppError('CONFLICT', 'The template is in use: retire it instead');
      await trx.deleteFrom('template').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'template.deleted', resourceType: 'template', resourceId: id, details: { key: row.key, name: row.name } });
    });
  }

  async addField(id: string, ifMatch: string | undefined, input: CreateTemplateField): Promise<TemplateResult & { fieldId: string }> {
    await this.authz.requirePermission('admin.templates', { type: 'template', id });
    return this.db.tx(async (trx) => {
      const row = await this.selectTemplate(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'template');
      const fields = await loadFields(trx, id);
      if (fields.length >= MAX_FIELDS) throw new AppError('CONFLICT', `A template has at most ${MAX_FIELDS} fields`);
      const used = new Set(fields.map((f) => f.key));
      const key = input.key ?? uniqueKey(suggestKey(input.label), used);
      if (used.has(key)) throw new AppError('NAME_CONFLICT', `The template already has a field "${key}"`);
      validateDefinition({ key, type: input.type, multi: input.multi, validation: input.validation, defaultValue: input.defaultValue }, '');
      assertAutofileConfig({ fieldHints: [{ path: 'extractionHints', hints: input.extractionHints }] });
      const position = Math.min(input.position ?? fields.length, fields.length);
      const fieldId = await insertField(trx, id, key, input, fields.length);
      if (position < fields.length) {
        const order = fields.map((f) => f.id);
        order.splice(position, 0, fieldId);
        await renumber(trx, order);
      }
      await bump(trx, id);
      await this.audit.record(trx, { action: 'template.field_added', resourceType: 'template', resourceId: id, details: { key: row.key, field: key, label: input.label, type: input.type } });
      return { ...(await this.toResult(trx, await this.selectTemplate(trx, id, false))), fieldId };
    });
  }

  async updateField(id: string, fieldId: string, ifMatch: string | undefined, input: UpdateTemplateField): Promise<TemplateResult> {
    await this.authz.requirePermission('admin.templates', { type: 'template', id });
    return this.db.tx(async (trx) => {
      const row = await this.selectTemplate(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'template');
      const fields = await loadFields(trx, id);
      const field = fields.find((f) => f.id === fieldId);
      if (!field) throw new AppError('NOT_FOUND', 'Field not found');
      const inUse = (await fieldsInUse(trx, [fieldId])).has(fieldId);
      const structural = (['key', 'type', 'multi'] as const).filter((k) => input[k] !== undefined && input[k] !== field[k]);
      if (structural.length && inUse) {
        throw new AppError('CONFLICT', `The field has values: its ${structural.join(', ')} cannot change (D-21). Retire it and add a new field.`);
      }
      if (input.key !== undefined && input.key !== field.key && fields.some((f) => f.key === input.key)) {
        throw new AppError('NAME_CONFLICT', `The template already has a field "${input.key}"`);
      }
      const next = {
        key: input.key ?? field.key,
        type: input.type ?? field.type,
        multi: input.multi ?? field.multi,
        validation: input.validation ?? field.validation,
        defaultValue: input.defaultValue !== undefined ? input.defaultValue : field.defaultValue,
      };
      validateDefinition(next, '');
      const set: Record<string, unknown> = {};
      const changed: Record<string, unknown> = {};
      const put = (col: string, prop: string, value: unknown, before: unknown) => {
        if (value === undefined || JSON.stringify(value) === JSON.stringify(before)) return;
        set[col] = value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
        changed[prop] = { from: before, to: value };
      };
      put('key', 'key', input.key, field.key);
      put('label', 'label', input.label, field.label);
      put('type', 'type', input.type, field.type);
      put('required', 'required', input.required, field.required);
      put('multi', 'multi', input.multi, field.multi);
      put('validation', 'validation', input.validation, field.validation);
      put('help', 'help', input.help, field.help);
      put('searchable', 'searchable', input.searchable, field.searchable);
      put('retired', 'retired', input.retired, field.retired);
      if (input.defaultValue !== undefined && JSON.stringify(input.defaultValue) !== JSON.stringify(field.defaultValue)) {
        set.default_value = json(input.defaultValue);
        changed.defaultValue = { from: field.defaultValue, to: input.defaultValue };
      }
      assertAutofileConfig({ fieldHints: [{ path: 'extractionHints', hints: input.extractionHints }] });
      if (input.extractionHints !== undefined) {
        set.extraction_hints = json(input.extractionHints);
        changed.extractionHints = true;
      }
      if (Object.keys(set).length) await trx.updateTable('template_field').set(set).where('id', '=', fieldId).execute();
      if (input.position !== undefined) {
        const order = fields.map((f) => f.id).filter((f) => f !== fieldId);
        order.splice(Math.min(input.position, order.length), 0, fieldId);
        if (order.some((f, i) => fields[i]?.id !== f)) {
          await renumber(trx, order);
          changed.position = { from: fields.indexOf(field), to: order.indexOf(fieldId) };
        }
      }
      if (!Object.keys(changed).length) return this.toResult(trx, row);
      await bump(trx, id);
      await this.audit.record(trx, { action: 'template.field_updated', resourceType: 'template', resourceId: id, details: { key: row.key, field: field.key, ...changed } });
      return this.toResult(trx, await this.selectTemplate(trx, id, false));
    });
  }

  async deleteField(id: string, fieldId: string, ifMatch: string | undefined): Promise<TemplateResult> {
    await this.authz.requirePermission('admin.templates', { type: 'template', id });
    return this.db.tx(async (trx) => {
      const row = await this.selectTemplate(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'template');
      const fields = await loadFields(trx, id);
      const field = fields.find((f) => f.id === fieldId);
      if (!field) throw new AppError('NOT_FOUND', 'Field not found');
      if ((await fieldsInUse(trx, [fieldId])).has(fieldId)) throw new AppError('CONFLICT', 'The field has values: retire it instead (D-21)');
      await trx.deleteFrom('template_field').where('id', '=', fieldId).execute();
      await renumber(trx, fields.map((f) => f.id).filter((f) => f !== fieldId));
      await bump(trx, id);
      await this.audit.record(trx, { action: 'template.field_deleted', resourceType: 'template', resourceId: id, details: { key: row.key, field: field.key, label: field.label } });
      return this.toResult(trx, await this.selectTemplate(trx, id, false));
    });
  }

  // ---- helpers ----

  private async selectTemplate(trx: Tx, id: string, forUpdate: boolean): Promise<TemplateRow> {
    let q = trx.selectFrom('template').select(TEMPLATE_COLUMNS).where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new AppError('NOT_FOUND', 'Template not found');
    return row;
  }

  private async templateInUse(trx: Tx, id: string): Promise<boolean> {
    const doc = await templateUsedByDocuments(trx, id);
    if (doc) return true;
    const fields = await trx.selectFrom('template_field').select('id').where('template_id', '=', id).execute();
    return (await fieldsInUse(trx, fields.map((f) => f.id))).size > 0;
  }

  private async assertNameFree(trx: Tx, name: string, except: string | null): Promise<void> {
    let q = trx.selectFrom('template').select('id').where(sql<SqlBool>`lower(name) = lower(${name})`);
    if (except) q = q.where('id', '<>', except);
    if (await q.executeTakeFirst()) throw new AppError('NAME_CONFLICT', `A template named "${name}" already exists`);
  }

  private async freeTemplateKey(trx: Tx, base: string): Promise<string> {
    const rows = await trx.selectFrom('template').select('key').where(sql<SqlBool>`key like ${`${base.slice(0, 55)}%`}`).execute();
    return uniqueKey(base, new Set(rows.map((r) => r.key)));
  }

  private async toResult(trx: Tx, row: TemplateRow): Promise<TemplateResult> {
    const fields = await loadFields(trx, row.id);
    const used = await fieldsInUse(trx, fields.map((f) => f.id));
    const docUses = await templateUsedByDocuments(trx, row.id);
    return {
      etag: row.row_version,
      template: {
        id: row.id,
        key: row.key,
        name: row.name,
        description: row.description,
        docType: row.doc_type,
        status: row.status as TemplateStatus,
        fields: fields.map((f, i) => toFieldDto(f, i, used.has(f.id))),
        inUse: !!docUses || used.size > 0,
        classificationRules: (row.classification_rules ?? null) as Record<string, unknown> | null,
        extractionHints: (row.extraction_hints ?? null) as Record<string, unknown> | null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        rowVersion: row.row_version,
      },
    };
  }
}

function toFieldDto(f: FieldRow, position: number, inUse: boolean): TemplateField {
  return {
    id: f.id,
    key: f.key,
    label: f.label,
    type: f.type,
    required: f.required,
    multi: f.multi,
    validation: f.validation as TemplateField['validation'],
    defaultValue: f.defaultValue as TemplateField['defaultValue'],
    help: f.help,
    searchable: f.searchable,
    position,
    retired: f.retired,
    inUse,
    extractionHints: f.extractionHints,
  };
}

function json(v: unknown): string | null {
  return v === undefined || v === null ? null : JSON.stringify(v);
}

function uniqueKey(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const k = `${base.slice(0, 58)}_${i}`;
    if (!used.has(k)) return k;
  }
}

function validateDefinition(def: { key: string; type: FieldType; multi: boolean; validation: FieldValidation; defaultValue?: unknown }, prefix: string): void {
  const problems = checkFieldDefinition(def);
  if (problems.length) {
    throw new AppError('VALIDATION_FAILED', problems[0]!.message, { errors: problems.map((p) => ({ path: `${prefix}${p.path}`, message: p.message })) });
  }
}

async function insertField(trx: Tx, templateId: string, key: string, f: CreateTemplateField, order: number): Promise<string> {
  const id = newId();
  await trx
    .insertInto('template_field')
    .values({
      tenant_id: sql<string>`app_current_tenant()`,
      id,
      template_id: templateId,
      key,
      label: f.label,
      type: f.type,
      required: f.required,
      multi: f.multi,
      validation: JSON.stringify(f.validation),
      default_value: json(f.defaultValue),
      help: f.help ?? null,
      searchable: f.searchable,
      sort_order: order,
      extraction_hints: json(f.extractionHints),
    })
    .execute();
  return id;
}

/** sort_order = index in `order` (one statement). */
async function renumber(trx: Tx, order: readonly string[]): Promise<void> {
  if (!order.length) return;
  await sql`update template_field f set sort_order = o.n - 1
              from unnest(${sql.val([...order])}::uuid[]) with ordinality as o(id, n)
             where f.id = o.id`.execute(trx);
}

async function bump(trx: Tx, id: string): Promise<void> {
  await trx.updateTable('template').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', id).execute();
}
