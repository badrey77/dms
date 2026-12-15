/**
 * Phase 4 (Metadata) shapes, typed by hand: templates and fields (T4.01), document metadata (T4.02), tags (T4.03),
 * links (T4.04) and metadata history (T4.05). CORE builds these endpoints in parallel; every name and shape here is
 * an assumption recorded in docs/planning/phase4-interfaces-ui.md so integration can swap them for the generated
 * model (Orval) with a rename at most.
 */
import type { UserSummary } from '../generated/model';

/* ------------------------------------------------------------------ templates (T4.01, D-21) */

/** The D-21 field types (CONC list). Long text is `text` + `multiline`; multi-select is `enum` + `multi`. */
export const FIELD_TYPES = ['text', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'lookup', 'user'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** `template_field.validation` (CONC jsonb): only the keys that apply to the field's type are set. */
export interface FieldValidation {
  /** ECMAScript-compatible pattern, anchored by the validator (`^(?:…)$`). text and lookup. */
  regex?: string | null;
  /** number / money: minimum and maximum value; text: minimum and maximum length. */
  min?: number | null;
  max?: number | null;
  /** enum: the allowed values, in display order. Additive: values can be added, never removed (D-21). */
  enum?: string[] | null;
  /** money: ISO 4217 currency of the field (default EUR). */
  currency?: string | null;
}

export interface TemplateField {
  id: string;
  /** Stable machine key, unique in the template (`^[a-z][a-zA-Z0-9_]*$`). Immutable once saved. */
  key: string;
  label: string;
  /** Immutable once saved (D-21: a breaking change needs a new template key). */
  type: FieldType;
  required: boolean;
  /** enum and user: several values. Immutable once saved. */
  multi: boolean;
  /** text only: shown as a multi-line text area (long text). */
  multiline: boolean;
  description: string | null;
  validation: FieldValidation;
  /** 0-based display order. */
  sortOrder: number;
  /** Retired fields keep their values but are hidden from new edits (D-21 "retire a field"). */
  retired: boolean;
  /** True once any document holds a value for this field (the UI then shows why some edits are locked). */
  inUse?: boolean;
}

export type TemplateStatus = 'active' | 'retired';

export interface Template {
  id: string;
  /** Unique per tenant (D-21), immutable. */
  key: string;
  name: string;
  description: string | null;
  status: TemplateStatus;
  /** Ordered by `sortOrder`, retired fields included. */
  fields: TemplateField[];
  /** Documents using the template. */
  documentCount: number;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface TemplateSummary {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: TemplateStatus;
  fieldCount: number;
  documentCount: number;
  updatedAt: string;
}

export interface TemplateList {
  items: TemplateSummary[];
}

/** A field in `POST /templates` and `PUT /templates/{id}`: with `id` = an existing field, without = a new one. */
export interface TemplateFieldInput {
  id?: string;
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  multi: boolean;
  multiline: boolean;
  description: string | null;
  validation: FieldValidation;
  retired: boolean;
}

export interface CreateTemplateRequest {
  key: string;
  name: string;
  description: string | null;
  /** Array order = `sortOrder`. */
  fields: TemplateFieldInput[];
}

/**
 * `PUT /templates/{id}` (If-Match): the whole definition. The server checks it is additive (D-21) and answers 422
 * `TEMPLATE_CHANGE_NOT_ADDITIVE` with per-field errors (`fields[3].type`) otherwise. Fields left out are an error
 * (retire them instead).
 */
export interface UpdateTemplateRequest {
  name: string;
  description: string | null;
  status: TemplateStatus;
  fields: TemplateFieldInput[];
}

/* ------------------------------------------------------------------ metadata (T4.02) */

/** money: a decimal string (no float rounding) and its currency. */
export interface MoneyValue {
  amount: string;
  currency: string;
}

/** user: the principal; `displayName` is filled by the server on reads and ignored on writes. */
export interface PrincipalValue {
  id: string;
  displayName: string;
}

/**
 * A field value on the wire: text / lookup / enum → string, date → `YYYY-MM-DD`, datetime → ISO 8601 UTC,
 * number → number, boolean → boolean, money → `MoneyValue`, user → `PrincipalValue`; `multi` fields → an array.
 * `null` (or a missing key) = no value.
 */
export type MetadataScalar = string | number | boolean | MoneyValue | PrincipalValue;
export type MetadataValue = MetadataScalar | MetadataScalar[] | null;
export type MetadataValues = Record<string, MetadataValue>;

export interface TemplateRef {
  id: string;
  key: string;
  name: string;
}

export interface Tag {
  id: string;
  name: string;
  /** Number of documents with the tag (autocomplete ordering); optional. */
  usageCount?: number;
}

/**
 * `GET /documents/{id}/metadata` (+ `ETag` = the document's `W/"<row_version>"`, D-22). Values are keyed by field
 * key; `template` carries the full definition so the form renders without a second call.
 */
export interface DocumentMetadata {
  documentId: string;
  template: (TemplateRef & { fields: TemplateField[] }) | null;
  values: MetadataValues;
  tags: Tag[];
  rowVersion: number;
  updatedAt: string;
  updatedBy: UserSummary | null;
}

/** `PUT /documents/{id}/metadata` (If-Match): the whole value set of the current template. */
export interface PutMetadataRequest {
  values: MetadataValues;
}

/**
 * `PUT /documents/{id}/template` (If-Match): switch template. `mapping` = new field key → old field key whose value
 * moves over (types must match); old values not mapped are dropped (they stay in the history). `templateId: null`
 * removes the template.
 */
export interface ChangeTemplateRequest {
  templateId: string | null;
  mapping: Record<string, string>;
}

/** `PUT /documents/{id}/tags` (If-Match): the full set, by tag id. */
export interface PutTagsRequest {
  tagIds: string[];
}

export interface TagList {
  items: Tag[];
}

/* ------------------------------------------------------------------ links (T4.04, D-21) */

/** CONC list + `reply_to` (D-21). */
export const LINK_TYPES = ['related', 'reference', 'attachment_of', 'supersedes', 'email_parent', 'reply_to'] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export interface DocumentLink {
  id: string;
  type: LinkType;
  /** `outgoing`: this document → `document`; `incoming`: `document` → this one. */
  direction: 'outgoing' | 'incoming';
  /** The other end (only links whose both ends the caller can read are listed). */
  document: { id: string; name: string; mime: string | null };
  createdAt: string;
  createdBy: UserSummary | null;
}

export interface DocumentLinkList {
  items: DocumentLink[];
}

export interface CreateLinkRequest {
  targetId: string;
  type: LinkType;
}

/* ------------------------------------------------------------------ history (T4.05) */

export interface MetadataChange {
  /** Field key, or `$template` / `$tags` / `$links` for the non-field changes. */
  field: string;
  /** The field label at the time of the change (fallback: the key). */
  label: string;
  before: MetadataValue;
  after: MetadataValue;
}

export type MetadataHistoryAction = 'metadata.updated' | 'template.changed' | 'tags.changed' | 'link.created' | 'link.deleted';

export interface MetadataHistoryEntry {
  id: string;
  at: string;
  actor: UserSummary | null;
  action: MetadataHistoryAction;
  changes: MetadataChange[];
}

export interface MetadataHistoryPage {
  items: MetadataHistoryEntry[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ document name search (link picker) */

export interface DocumentNameHit {
  id: string;
  name: string;
  mime: string | null;
  folderPath: string;
}

export interface DocumentNameHits {
  items: DocumentNameHit[];
}

/* ------------------------------------------------------------------ helpers */

const KEY_RE = /^[a-z][a-zA-Z0-9_]*$/;

/** True for a valid field or template key (camelCase or snake_case, starts with a lower-case letter, ≤ 64). */
export function isValidKey(key: string): boolean {
  return KEY_RE.test(key) && key.length <= 64;
}

/** A key derived from a label: "Invoice no" → "invoiceNo", "Montant TTC" → "montantTtc". */
export function keyFromLabel(label: string): string {
  const words = label
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const key = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase())).join('');
  const safe = /^[a-z]/.test(key) ? key : key ? `f${key}` : '';
  return safe.slice(0, 64);
}

/** The field types two fields need to share for a value to move over on a template change. */
export function canMapField(from: Pick<TemplateField, 'type' | 'multi'>, to: Pick<TemplateField, 'type' | 'multi'>): boolean {
  return from.type === to.type && (from.multi === to.multi || (!from.multi && to.multi));
}
