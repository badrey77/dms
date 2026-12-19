/**
 * Typed EAV storage (T4.02, D-21): template fields and `field_value` rows. Metadata-internal; other contexts read
 * metadata through {@link MetadataService} (the Phase 5 indexer included).
 */
import { newId } from '@dms/contracts';
import type { FieldDef, FieldType, FieldValidation, MetadataValue, MoneyValue, ScalarValue } from '@dms/domain/metadata';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';

export interface FieldRow extends FieldDef {
  id: string;
  templateId: string;
  defaultValue: MetadataValue;
  help: string | null;
  searchable: boolean;
  position: number;
  extractionHints: Record<string, unknown> | null;
}

const FIELD_COLUMNS = [
  'id',
  'template_id',
  'key',
  'label',
  'type',
  'required',
  'multi',
  'validation',
  'default_value',
  'help',
  'searchable',
  'sort_order',
  'retired',
  'extraction_hints',
] as const;

type RawField = {
  id: string;
  template_id: string;
  key: string;
  label: string;
  type: string;
  required: boolean;
  multi: boolean;
  validation: unknown;
  default_value: unknown;
  help: string | null;
  searchable: boolean;
  sort_order: number;
  retired: boolean;
  extraction_hints: unknown;
};

function toFieldRow(r: RawField): FieldRow {
  return {
    id: r.id,
    templateId: r.template_id,
    key: r.key,
    label: r.label,
    type: r.type as FieldType,
    required: r.required,
    multi: r.multi,
    validation: (r.validation ?? {}) as FieldValidation,
    defaultValue: (r.default_value ?? null) as MetadataValue,
    help: r.help,
    searchable: r.searchable,
    position: r.sort_order,
    retired: r.retired,
    extractionHints: (r.extraction_hints ?? null) as Record<string, unknown> | null,
  };
}

/** Fields of one template, by position (retired included). */
export async function loadFields(trx: Tx, templateId: string): Promise<FieldRow[]> {
  const rows = await trx.selectFrom('template_field').select(FIELD_COLUMNS).where('template_id', '=', templateId).orderBy('sort_order').orderBy('id').execute();
  return rows.map(toFieldRow);
}

/** Field ids (of the given ones) that have at least one value. */
export async function fieldsInUse(trx: Tx, fieldIds: readonly string[]): Promise<Set<string>> {
  if (!fieldIds.length) return new Set();
  const rows = await trx
    .selectFrom('template_field as f')
    .select('f.id')
    .where(sql<SqlBool>`f.id = any(${sql.val([...fieldIds])}::uuid[])`)
    .where((eb) => eb.exists(eb.selectFrom('field_value as v').select(sql`1`.as('one')).whereRef('v.field_id', '=', 'f.id')))
    .execute();
  return new Set(rows.map((r) => r.id));
}

type ValueRow = {
  field_id: string;
  ordinal: number;
  value_text: string | null;
  value_num: string | null;
  value_date: string | null;
  value_ts: Date | null;
  value_bool: boolean | null;
  value_uuid: string | null;
};

function toScalar(type: FieldType, r: ValueRow): ScalarValue | null {
  switch (type) {
    case 'number':
      return r.value_num === null ? null : Number(r.value_num);
    case 'money':
      return r.value_num === null || r.value_text === null ? null : ({ amount: Number(r.value_num), currency: r.value_text } satisfies MoneyValue);
    case 'date':
      return r.value_date;
    case 'datetime':
      return r.value_ts ? r.value_ts.toISOString() : null;
    case 'boolean':
      return r.value_bool;
    case 'user':
      return r.value_uuid;
    default:
      return r.value_text;
  }
}

function toColumns(type: FieldType, v: ScalarValue) {
  const none = { value_text: null, value_num: null, value_date: null, value_ts: null, value_bool: null, value_uuid: null } as {
    value_text: string | null;
    value_num: string | null;
    value_date: string | null;
    value_ts: Date | null;
    value_bool: boolean | null;
    value_uuid: string | null;
  };
  switch (type) {
    case 'number':
      return { ...none, value_num: String(v) };
    case 'money': {
      const m = v as MoneyValue;
      return { ...none, value_num: String(m.amount), value_text: m.currency };
    }
    case 'date':
      return { ...none, value_date: v as string };
    case 'datetime':
      return { ...none, value_ts: new Date(v as string) };
    case 'boolean':
      return { ...none, value_bool: v as boolean };
    case 'user':
      return { ...none, value_uuid: v as string };
    default:
      return { ...none, value_text: v as string };
  }
}

/** Stored values of a document for the given fields, by field key (fields without a value are absent). */
export async function readValues(trx: Tx, documentId: string, fields: readonly FieldRow[]): Promise<Record<string, MetadataValue>> {
  if (!fields.length) return {};
  const byId = new Map(fields.map((f) => [f.id, f]));
  const rows = await trx
    .selectFrom('field_value')
    .select([
      'field_id',
      'ordinal',
      'value_text',
      sql<string | null>`value_num::text`.as('value_num'),
      sql<string | null>`value_date::text`.as('value_date'),
      'value_ts',
      'value_bool',
      'value_uuid',
    ])
    .where('document_id', '=', documentId)
    .where(sql<SqlBool>`field_id = any(${sql.val([...byId.keys()])}::uuid[])`)
    .orderBy('field_id')
    .orderBy('ordinal')
    .execute();
  const out: Record<string, MetadataValue> = {};
  for (const r of rows) {
    const f = byId.get(r.field_id)!;
    const s = toScalar(f.type, r);
    if (s === null) continue;
    if (f.multi) out[f.key] = [...((out[f.key] as ScalarValue[] | undefined) ?? []), s];
    else out[f.key] = s;
  }
  return out;
}

/**
 * Where each stored value came from, by field key (fields without a value are absent). For multi-value fields the
 * lowest confidence of the values wins (and the source of that value).
 */
export async function readProvenance(
  trx: Tx,
  documentId: string,
  fields: readonly FieldRow[],
): Promise<Record<string, { source: ValueSource; confidence: number | null }>> {
  if (!fields.length) return {};
  const byId = new Map(fields.map((f) => [f.id, f]));
  const rows = await trx
    .selectFrom('field_value')
    .select(['field_id', 'source', 'confidence'])
    .where('document_id', '=', documentId)
    .where(sql<SqlBool>`field_id = any(${sql.val([...byId.keys()])}::uuid[])`)
    .orderBy('field_id')
    .orderBy('ordinal')
    .execute();
  const out: Record<string, { source: ValueSource; confidence: number | null }> = {};
  for (const r of rows) {
    const key = byId.get(r.field_id)!.key;
    const confidence = r.confidence === null || r.confidence === undefined ? null : Number(r.confidence);
    const prev = out[key];
    if (!prev || (confidence !== null && (prev.confidence === null || confidence < prev.confidence))) {
      out[key] = { source: r.source as ValueSource, confidence };
    }
  }
  return out;
}

/** Replace the values of these fields (null = delete). */
export type ValueSource = 'user' | 'extraction' | 'import' | 'lookup' | 'review';
export interface ValueProvenance {
  source?: ValueSource;
  confidence?: number | null;
  /** Where on the page the value was read: `{page, x, y, w, h}` (0..1, OCR word coordinates). */
  bbox?: { page: number; x: number; y: number; w: number; h: number } | null;
}

export async function writeValues(trx: Tx, documentId: string, items: readonly ({ field: FieldRow; value: MetadataValue } & ValueProvenance)[], source: ValueSource = 'user'): Promise<void> {
  if (!items.length) return;
  await trx
    .deleteFrom('field_value')
    .where('document_id', '=', documentId)
    .where(sql<SqlBool>`field_id = any(${sql.val(items.map((i) => i.field.id))}::uuid[])`)
    .execute();
  const rows = items.flatMap(({ field, value, source: itemSource, confidence, bbox }) =>
    value === null
      ? []
      : (Array.isArray(value) ? value : [value]).map((v, ordinal) => ({
          tenant_id: sql<string>`app_current_tenant()`,
          id: newId(),
          document_id: documentId,
          field_id: field.id,
          ordinal,
          source: itemSource ?? source,
          confidence: confidence ?? null,
          bbox: bbox ? JSON.stringify(bbox) : null,
          ...toColumns(field.type, v),
        })),
  );
  if (rows.length) await trx.insertInto('field_value').values(rows).execute();
}

/** Delete every value of a document (template change). */
export async function deleteAllValues(trx: Tx, documentId: string): Promise<void> {
  await trx.deleteFrom('field_value').where('document_id', '=', documentId).execute();
}
