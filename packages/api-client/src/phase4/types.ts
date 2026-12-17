/**
 * Phase 4 (Metadata) view model and its conversions to and from CORE's wire shapes (T4.01–T4.05,
 * docs/planning/phase4-interfaces.md). The wire types are generated (`Template`, `TemplateField`, `DocumentMetadata`,
 * `Tag`, `DocumentLink`, `MetadataHistoryPage`, …); the web app's forms work on the view below, which is what
 * `@dms/ui` DynamicForm takes:
 * - long text is `text` + `multiline` (wire: type `longtext`); enum options are a list of values (wire: `options`);
 *   text length bounds are `min` / `max` (wire: `minLength` / `maxLength`);
 * - money amounts are decimal strings (wire: numbers); user values carry their display name (wire: the user id, with
 *   `users[]` on the side).
 */
import { KEY_RE, suggestKey } from '@dms/domain/metadata';
import type {
  FieldValidation,
  FieldValue,
  MetadataHistoryEntry,
  Tag,
  Template,
  TemplateField,
  TemplateFieldType,
  TemplateRef,
  TemplateStatus,
  UserSummary,
  ValueProvenance,
} from '../generated/model';

/* ------------------------------------------------------------------ view model: templates */

/** The field kinds the editor offers (D-21). Long text is `text` + `multiline`; multi-select is `enum` + `multi`. */
export const FIELD_TYPES = ['text', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'lookup', 'user'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Validation rules as the form uses them; only the keys that apply to the field's type are set. */
export interface FieldRules {
  /** text, lookup: the whole value must match (`^(?:regex)$`). */
  regex?: string | null;
  /** number / money: the value; text: the length. */
  min?: number | null;
  max?: number | null;
  /** enum: the allowed values, in display order. */
  enum?: string[] | null;
  /** money: ISO 4217 code (default EUR). */
  currency?: string | null;
}

export interface FormField {
  id: string;
  /** `^[a-z][a-z0-9_]{0,62}$`; frozen once the field is in use (D-21). */
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  multi: boolean;
  /** text shown as a text area (wire type `longtext`). */
  multiline: boolean;
  /** Help text (wire `help`). */
  description: string | null;
  validation: FieldRules;
  /** 0-based display order (wire `position`). */
  sortOrder: number;
  retired: boolean;
  /** Some document has a value: key, type (incl. multiline) and multi are frozen. */
  inUse: boolean;
}

export interface FormTemplate {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: TemplateStatus;
  /** By position, retired fields included. */
  fields: FormField[];
  /** A document uses the template (it cannot be deleted, only retired). */
  inUse: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** A field in the editor: with `id` = saved on the server, without = new. */
export interface TemplateFieldInput {
  id?: string;
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  multi: boolean;
  multiline: boolean;
  description: string | null;
  validation: FieldRules;
  retired: boolean;
}

export interface CreateTemplateRequest {
  key: string;
  name: string;
  description: string | null;
  /** Array order = display order. */
  fields: TemplateFieldInput[];
}

/** The editor's whole definition; `saveTemplate` turns it into CORE's PATCH / per-field calls. */
export interface UpdateTemplateRequest {
  name: string;
  description: string | null;
  status: TemplateStatus;
  fields: TemplateFieldInput[];
}

/* ------------------------------------------------------------------ view model: values */

/** money in the form: a decimal string (no float rounding while typing) and its currency. */
export interface MoneyInput {
  amount: string;
  currency: string;
}

/** user in the form: the user id and its display name. */
export interface PrincipalValue {
  id: string;
  displayName: string;
}

export type MetadataScalar = string | number | boolean | MoneyInput | PrincipalValue;
export type MetadataValue = MetadataScalar | MetadataScalar[] | null;
/** Values keyed by field key. */
export type FormValues = Record<string, MetadataValue>;

/** `GET /documents/{id}/metadata` with the template's fields, in the form's shapes. */
export interface MetadataView {
  documentId: string;
  template: (TemplateRef & { fields: FormField[] }) | null;
  values: FormValues;
  /** Source (and confidence of extracted values) of each non-empty value, by field key. */
  provenance: Record<string, ValueProvenance>;
  tags: Tag[];
  /** The metadata ETag is `W/"<metadataVersion>"` (not the document row version). */
  metadataVersion: number;
  updatedAt: string | null;
  updatedBy: UserSummary | null;
}

/* ------------------------------------------------------------------ view model: history */

export interface HistoryChange {
  /** Field key, or `template` / `tags`. */
  field: string;
  label: string;
  /** The field type at the time of the change (null for `template` and `tags`). */
  type: FieldType | null;
  before: MetadataValue;
  after: MetadataValue;
}

export interface HistoryItem {
  id: string;
  at: string;
  actor: UserSummary | null;
  action: MetadataHistoryEntry['action'];
  changes: HistoryChange[];
}

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ link picker */

export interface DocumentNameHit {
  id: string;
  name: string;
  mime: string | null;
  folderPath: string;
}

export interface DocumentNameHits {
  items: DocumentNameHit[];
}

/** CORE's link types (D-21), in the order the picker lists them. */
export const LINK_TYPES = ['related', 'reference', 'attachment_of', 'supersedes', 'email_parent', 'reply_to'] as const;

/* ------------------------------------------------------------------ keys */

/** True for a valid template or field key (CORE: `^[a-z][a-z0-9_]{0,62}$`). */
export function isValidKey(key: string): boolean {
  return KEY_RE.test(key);
}

/** The key CORE derives from a label: "Invoice no" → "invoice_no" (reserved search keys get `_field`). */
export function keyFromLabel(label: string): string {
  return label.trim() ? suggestKey(label) : '';
}

/** Whether a value of field `from` can move to field `to` on a template change (CORE: same type, multi-compatible). */
export function canMapField(from: Pick<FormField, 'type' | 'multi' | 'multiline'>, to: Pick<FormField, 'type' | 'multi' | 'multiline'>): boolean {
  return from.type === to.type && from.multiline === to.multiline && (from.multi === to.multi || (!from.multi && to.multi));
}

/* ------------------------------------------------------------------ wire → view */

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function toFieldType(t: TemplateFieldType): { type: FieldType; multiline: boolean } {
  return t === 'longtext' ? { type: 'text', multiline: true } : { type: t, multiline: false };
}

function toRules(type: TemplateFieldType, v: FieldValidation): FieldRules {
  const out: FieldRules = {};
  if (v.regex) out.regex = v.regex;
  if (type === 'text' || type === 'longtext' || type === 'lookup') {
    if (v.minLength !== undefined) out.min = v.minLength;
    if (v.maxLength !== undefined) out.max = v.maxLength;
  } else if (type === 'number' || type === 'money') {
    if (num(v.min) !== null) out.min = num(v.min);
    if (num(v.max) !== null) out.max = num(v.max);
  }
  if (v.options) out.enum = v.options.map((o) => o.value);
  if (v.currency) out.currency = v.currency;
  return out;
}

export function toFormField(f: TemplateField): FormField {
  return {
    id: f.id,
    key: f.key,
    label: f.label,
    ...toFieldType(f.type),
    required: f.required,
    multi: f.multi,
    description: f.help ?? null,
    validation: toRules(f.type, f.validation),
    sortOrder: f.position,
    retired: f.retired,
    inUse: f.inUse,
  };
}

export function toFormTemplate(t: Template): FormTemplate {
  return {
    id: t.id,
    key: t.key,
    name: t.name,
    description: t.description ?? null,
    status: t.status,
    fields: [...t.fields].sort((a, b) => a.position - b.position).map(toFormField),
    inUse: t.inUse,
    rowVersion: t.rowVersion,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

/** A wire value in the form's shapes: money amounts as strings, user ids with their display names. */
export function toFormValue(type: FieldType | null, v: unknown, users: readonly UserSummary[] = []): MetadataValue {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map((x) => toFormValue(type, x, users) as MetadataScalar).filter((x) => x !== null);
  if (isObject(v) && 'amount' in v) {
    const amount = typeof v.amount === 'number' ? String(v.amount) : String(v.amount ?? '');
    return { amount, currency: typeof v.currency === 'string' ? v.currency : 'EUR' };
  }
  if (type === 'user' && typeof v === 'string') return { id: v, displayName: users.find((u) => u.id === v)?.displayName ?? v };
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  return String(v);
}

/** Money amounts shown with the field's decimals (2 by default) when the form opens. */
function withDecimals(f: FormField, v: MetadataValue): MetadataValue {
  if (f.type !== 'money' || !isObject(v) || typeof v.amount !== 'string' || v.amount === '') return v;
  const n = Number(v.amount);
  return Number.isFinite(n) ? { ...(v as MoneyInput), amount: n.toFixed(2) } : v;
}

export function toFormValues(fields: readonly FormField[], values: Record<string, FieldValue | undefined>, users: readonly UserSummary[]): FormValues {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const out: FormValues = {};
  for (const [k, v] of Object.entries(values)) {
    const f = byKey.get(k);
    out[k] = f ? withDecimals(f, toFormValue(f.type, v, users)) : toFormValue(null, v, users);
  }
  return out;
}

/* ------------------------------------------------------------------ view → wire */

export function toWireType(f: Pick<TemplateFieldInput, 'type' | 'multiline'>): TemplateFieldType {
  return f.type === 'text' && f.multiline ? 'longtext' : f.type;
}

/** The form's rules as CORE's `validation` (only the keys that apply to the type). */
export function toWireValidation(f: Pick<TemplateFieldInput, 'type' | 'multiline' | 'validation'>): FieldValidation {
  const v = f.validation;
  const out: FieldValidation = {};
  if ((f.type === 'text' || f.type === 'lookup') && v.regex) out.regex = v.regex;
  if (f.type === 'text' || f.type === 'lookup') {
    if (v.min != null) out.minLength = v.min;
    if (v.max != null) out.maxLength = v.max;
  }
  if (f.type === 'number' || f.type === 'money') {
    if (v.min != null) out.min = v.min;
    if (v.max != null) out.max = v.max;
  }
  if (f.type === 'money' && v.currency) out.currency = v.currency;
  if (f.type === 'enum') out.options = (v.enum ?? []).map((value) => ({ value, label: value }));
  return out;
}

/** A form value on the wire: money amounts as numbers, users as ids. */
export function toWireValue(v: MetadataValue | undefined): FieldValue {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map((x) => toWireValue(x)) as FieldValue;
  if (isObject(v) && 'amount' in v) {
    const m = v as unknown as MoneyInput;
    const n = Number(m.amount);
    return { amount: Number.isFinite(n) ? n : (m.amount as unknown as number), currency: m.currency };
  }
  if (isObject(v) && 'id' in v) return (v as unknown as PrincipalValue).id;
  return v as FieldValue;
}

export function toWireValues(values: FormValues): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [k, v] of Object.entries(values)) out[k] = toWireValue(v);
  return out;
}
