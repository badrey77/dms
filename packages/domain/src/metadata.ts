/**
 * Metadata templates and typed field values (T4.01, T4.02; D-21, CONC §2.4). Pure: the API validates with it, the
 * web app's DynamicForm can run the same checks client-side, and PIPE's `validate` stage (Phase 9) reuses it.
 *
 * A value on the wire is a scalar (`string | number | boolean | {amount, currency}`), an array of scalars for a
 * `multi` field, or null. {@link validateMetadata} normalizes input values and returns per-field errors.
 */

/** Field types (D-21: CONC's list; `longtext` is a multi-line text, `enum` with `multi` is a multi select). */
export const FIELD_TYPES = ['text', 'longtext', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'user', 'lookup'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Types that may be `multi` (several values). */
export const MULTI_TYPES: readonly FieldType[] = ['text', 'number', 'enum', 'user', 'lookup'];
/** Types that accept `regex`, `minLength`, `maxLength`. */
export const TEXT_TYPES: readonly FieldType[] = ['text', 'longtext', 'lookup'];
/** Types that accept `min` / `max`. */
export const RANGE_TYPES: readonly FieldType[] = ['number', 'money', 'date', 'datetime'];

export const TEXT_MAX = 1000;
export const LONGTEXT_MAX = 20000;
export const REGEX_MAX = 200;
export const OPTIONS_MAX = 500;
export const MULTI_MAX = 100;
export const DECIMALS_MAX = 6;
export const MONEY_DEFAULT_DECIMALS = 2;

/** Field and template keys: `invoice_no` (used as `invoice_no:value` in Phase 5 search). */
export const KEY_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Keys a field cannot have: built-in search fields (Phase 5). */
export const RESERVED_FIELD_KEYS: readonly string[] = [
  'id', 'name', 'tag', 'tags', 'folder', 'template', 'type', 'status', 'text', 'content', 'author', 'created', 'modified', 'updated', 'version',
];

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldValidation {
  /** text, longtext, lookup: the whole value must match (`^(?:regex)$`). */
  regex?: string;
  minLength?: number;
  maxLength?: number;
  /** number, money: numbers; date: `YYYY-MM-DD`; datetime: ISO 8601 with offset. Inclusive. */
  min?: number | string;
  max?: number | string;
  /** number, money: most fraction digits (money defaults to 2). */
  decimals?: number;
  /** enum: the allowed values. */
  options?: FieldOption[];
  /** money: ISO 4217 code; values without a currency get it, others must match. */
  currency?: string;
  /** lookup (Phase 16): the connector that will resolve values. Not checked in Phase 4. */
  lookup?: { connector: string; entity?: string };
}

export interface MoneyValue {
  amount: number;
  currency: string;
}
export type ScalarValue = string | number | boolean | MoneyValue;
export type MetadataValue = ScalarValue | ScalarValue[] | null;

/** What the validator needs of a template field. */
export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  multi: boolean;
  retired: boolean;
  validation: FieldValidation;
}

export const FIELD_ERROR_CODES = [
  'required',
  'type',
  'pattern',
  'min',
  'max',
  'min_length',
  'max_length',
  'option',
  'decimals',
  'currency',
  'too_many',
  'unknown_field',
  'retired',
  'unknown_user',
] as const;
export type FieldErrorCode = (typeof FIELD_ERROR_CODES)[number];

export interface FieldError {
  /** The field key. */
  field: string;
  code: FieldErrorCode;
  message: string;
}

export interface ValidationResult {
  /** Normalized values of the active fields (null = no value). */
  values: Record<string, MetadataValue>;
  errors: FieldError[];
  /** User ids referenced by `user` fields (the caller checks that they exist). */
  userIds: string[];
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Z]{3}$/;
const NUMERIC_RE = /^-?\d+(\.\d+)?$/;
/** A quantified group that itself contains a quantifier, e.g. `(a+)+`: catastrophic backtracking. */
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

export function isValidDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

export function isValidDateTime(s: string): boolean {
  return DATETIME_RE.test(s) && isValidDate(s.slice(0, 10)) && !Number.isNaN(Date.parse(s));
}

function fractionDigits(n: number): number {
  const s = String(n);
  if (s.includes('e')) return DECIMALS_MAX + 1;
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

/** `^(?:regex)$` or null when the pattern does not compile. */
export function compileFieldRegex(regex: string): RegExp | null {
  try {
    return new RegExp(`^(?:${regex})$`);
  } catch {
    return null;
  }
}

type Normalized = { ok: true; value: ScalarValue } | { ok: false; code: FieldErrorCode; message: string };

const fail = (code: FieldErrorCode, message: string): Normalized => ({ ok: false, code, message });

/** One scalar of a field (not null, not an array). */
export function normalizeScalar(f: Pick<FieldDef, 'label' | 'type' | 'validation'>, raw: unknown): Normalized {
  const v = f.validation;
  const L = f.label;
  switch (f.type) {
    case 'text':
    case 'longtext':
    case 'lookup': {
      if (typeof raw !== 'string') return fail('type', `${L} must be text`);
      const s = raw.trim();
      const cap = f.type === 'longtext' ? LONGTEXT_MAX : TEXT_MAX;
      const max = Math.min(v.maxLength ?? cap, cap);
      if (v.minLength !== undefined && s.length < v.minLength) return fail('min_length', `${L} needs at least ${v.minLength} characters`);
      if (s.length > max) return fail('max_length', `${L} can have at most ${max} characters`);
      if (v.regex) {
        const re = compileFieldRegex(v.regex);
        if (re && !re.test(s)) return fail('pattern', `${L} must match ${v.regex}`);
      }
      return { ok: true, value: s };
    }
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && NUMERIC_RE.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
      if (!Number.isFinite(n)) return fail('type', `${L} must be a number`);
      return checkNumber(L, n, v, v.decimals);
    }
    case 'money': {
      let amount: unknown = raw;
      let currency: unknown = v.currency;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        amount = (raw as Record<string, unknown>).amount;
        const c = (raw as Record<string, unknown>).currency;
        if (c !== undefined && c !== null) currency = c;
      }
      const n = typeof amount === 'number' ? amount : typeof amount === 'string' && NUMERIC_RE.test(amount.trim()) ? Number(amount.trim()) : Number.NaN;
      if (!Number.isFinite(n)) return fail('type', `${L} must be an amount`);
      if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) return fail('currency', `${L} needs a currency (3 capital letters, e.g. EUR)`);
      if (v.currency && currency !== v.currency) return fail('currency', `${L} must be in ${v.currency}`);
      const checked = checkNumber(L, n, v, v.decimals ?? MONEY_DEFAULT_DECIMALS);
      return checked.ok ? { ok: true, value: { amount: n, currency } } : checked;
    }
    case 'date': {
      if (typeof raw !== 'string' || !isValidDate(raw)) return fail('type', `${L} must be a date (YYYY-MM-DD)`);
      if (typeof v.min === 'string' && raw < v.min) return fail('min', `${L} must be on or after ${v.min}`);
      if (typeof v.max === 'string' && raw > v.max) return fail('max', `${L} must be on or before ${v.max}`);
      return { ok: true, value: raw };
    }
    case 'datetime': {
      if (typeof raw !== 'string' || !isValidDateTime(raw)) return fail('type', `${L} must be a date and time (ISO 8601 with offset)`);
      const t = Date.parse(raw);
      if (typeof v.min === 'string' && t < Date.parse(v.min)) return fail('min', `${L} must be at or after ${v.min}`);
      if (typeof v.max === 'string' && t > Date.parse(v.max)) return fail('max', `${L} must be at or before ${v.max}`);
      return { ok: true, value: new Date(t).toISOString() };
    }
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : fail('type', `${L} must be true or false`);
    case 'enum': {
      if (typeof raw !== 'string') return fail('type', `${L} must be one of its options`);
      if (!(v.options ?? []).some((o) => o.value === raw)) return fail('option', `${L}: "${raw}" is not one of its options`);
      return { ok: true, value: raw };
    }
    case 'user':
      if (typeof raw !== 'string' || !UUID_RE.test(raw)) return fail('type', `${L} must be a user id`);
      return { ok: true, value: raw.toLowerCase() };
  }
}

function checkNumber(L: string, n: number, v: FieldValidation, decimals: number | undefined): Normalized {
  if (decimals !== undefined && fractionDigits(n) > decimals) {
    return fail('decimals', decimals === 0 ? `${L} must be a whole number` : `${L} can have at most ${decimals} decimals`);
  }
  if (typeof v.min === 'number' && n < v.min) return fail('min', `${L} must be at least ${v.min}`);
  if (typeof v.max === 'number' && n > v.max) return fail('max', `${L} must be at most ${v.max}`);
  return { ok: true, value: n };
}

function isEmpty(raw: unknown): boolean {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '') || (Array.isArray(raw) && raw.length === 0);
}

/**
 * Normalize one field's input. `{value: null}` for an empty input (the caller decides about `required`).
 * Multi fields take an array (a single scalar is accepted as a one-item array); duplicates are dropped.
 */
export function normalizeFieldValue(f: FieldDef, raw: unknown): { value: MetadataValue; error?: FieldError } {
  if (isEmpty(raw)) return { value: null };
  if (f.multi) {
    const list = Array.isArray(raw) ? raw : [raw];
    if (list.length > MULTI_MAX) return { value: null, error: { field: f.key, code: 'too_many', message: `${f.label} can have at most ${MULTI_MAX} values` } };
    const out: ScalarValue[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (isEmpty(item)) continue;
      const n = normalizeScalar(f, item);
      if (!n.ok) return { value: null, error: { field: f.key, code: n.code, message: n.message } };
      const k = JSON.stringify(n.value);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(n.value);
      }
    }
    return { value: out.length ? out : null };
  }
  if (Array.isArray(raw)) return { value: null, error: { field: f.key, code: 'type', message: `${f.label} takes a single value` } };
  const n = normalizeScalar(f, raw);
  return n.ok ? { value: n.value } : { value: null, error: { field: f.key, code: n.code, message: n.message } };
}

/**
 * Validate a whole set of values against a template's fields (`PUT /documents/{id}/metadata`). Keys of active fields
 * that are absent mean "no value". Unknown keys and retired fields are errors. `required` is checked unless
 * `opts.skipRequired` (template change: required fields may stay empty until the next edit).
 */
export function validateMetadata(fields: readonly FieldDef[], input: Record<string, unknown>, opts: { skipRequired?: boolean } = {}): ValidationResult {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const errors: FieldError[] = [];
  const values: Record<string, MetadataValue> = {};
  const users = new Set<string>();
  for (const key of Object.keys(input)) {
    const f = byKey.get(key);
    if (!f) errors.push({ field: key, code: 'unknown_field', message: `"${key}" is not a field of this template` });
    else if (f.retired && !isEmpty(input[key])) errors.push({ field: key, code: 'retired', message: `${f.label} is retired and cannot be changed` });
  }
  for (const f of fields) {
    if (f.retired) continue;
    const { value, error } = normalizeFieldValue(f, input[f.key]);
    if (error) {
      errors.push(error);
      continue;
    }
    if (value === null && f.required && !opts.skipRequired) {
      errors.push({ field: f.key, code: 'required', message: `${f.label} is required` });
      continue;
    }
    values[f.key] = value;
    if (f.type === 'user' && value !== null) for (const u of Array.isArray(value) ? value : [value]) users.add(u as string);
  }
  return { values, errors, userIds: [...users] };
}

/** Stable equality of two normalized values (diffs for the audit trail). */
export function sameValue(a: MetadataValue | undefined, b: MetadataValue | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** A field key from a label: `Invoice no` → `invoice_no`; reserved keys get `_field`. */
export function suggestKey(label: string): string {
  let k = label
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!k) k = 'field';
  if (/^\d/.test(k)) k = `f_${k}`;
  k = k.slice(0, 57).replace(/_+$/, '');
  return RESERVED_FIELD_KEYS.includes(k) ? `${k}_field` : k;
}

/** A field definition as the admin API receives it (create, or create + update merged). */
export interface FieldDefinitionInput {
  key: string;
  type: FieldType;
  multi: boolean;
  validation: FieldValidation;
  defaultValue?: unknown;
}

/** Problems of a field definition (`path` relative to the field, e.g. `validation.regex`). Empty = valid. */
export function checkFieldDefinition(def: FieldDefinitionInput): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const v = def.validation;
  if (!KEY_RE.test(def.key)) out.push({ path: 'key', message: 'Keys are lowercase letters, digits and _, starting with a letter (≤ 63)' });
  else if (RESERVED_FIELD_KEYS.includes(def.key)) out.push({ path: 'key', message: `"${def.key}" is reserved (built-in search field)` });
  if (def.multi && !MULTI_TYPES.includes(def.type)) out.push({ path: 'multi', message: `A ${def.type} field cannot hold several values` });
  if (v.regex !== undefined) {
    if (!TEXT_TYPES.includes(def.type)) out.push({ path: 'validation.regex', message: `regex applies to text fields only` });
    else if (v.regex.length > REGEX_MAX) out.push({ path: 'validation.regex', message: `regex is limited to ${REGEX_MAX} characters` });
    else if (!compileFieldRegex(v.regex)) out.push({ path: 'validation.regex', message: 'regex does not compile' });
    else if (NESTED_QUANTIFIER_RE.test(v.regex)) out.push({ path: 'validation.regex', message: 'regex has nested quantifiers (e.g. (a+)+), which can be very slow' });
  }
  if ((v.minLength !== undefined || v.maxLength !== undefined) && !TEXT_TYPES.includes(def.type)) {
    out.push({ path: 'validation.maxLength', message: 'minLength / maxLength apply to text fields only' });
  } else if (v.minLength !== undefined && v.maxLength !== undefined && v.minLength > v.maxLength) {
    out.push({ path: 'validation.minLength', message: 'minLength is greater than maxLength' });
  }
  if (v.min !== undefined || v.max !== undefined) {
    if (!RANGE_TYPES.includes(def.type)) out.push({ path: 'validation.min', message: 'min / max apply to number, money, date and datetime fields only' });
    else {
      const ok = (x: number | string | undefined): boolean =>
        x === undefined || (def.type === 'date' ? typeof x === 'string' && isValidDate(x) : def.type === 'datetime' ? typeof x === 'string' && isValidDateTime(x) : typeof x === 'number' && Number.isFinite(x));
      if (!ok(v.min)) out.push({ path: 'validation.min', message: `min is not a valid ${def.type === 'money' ? 'number' : def.type}` });
      if (!ok(v.max)) out.push({ path: 'validation.max', message: `max is not a valid ${def.type === 'money' ? 'number' : def.type}` });
      if (ok(v.min) && ok(v.max) && v.min !== undefined && v.max !== undefined) {
        const lo = def.type === 'datetime' ? Date.parse(String(v.min)) : v.min;
        const hi = def.type === 'datetime' ? Date.parse(String(v.max)) : v.max;
        if (lo > hi) out.push({ path: 'validation.min', message: 'min is greater than max' });
      }
    }
  }
  if (v.decimals !== undefined && def.type !== 'number' && def.type !== 'money') out.push({ path: 'validation.decimals', message: 'decimals apply to number and money fields only' });
  if (v.currency !== undefined && (def.type !== 'money' || !CURRENCY_RE.test(v.currency))) out.push({ path: 'validation.currency', message: 'currency is a 3-letter ISO 4217 code on money fields' });
  if (def.type === 'enum') {
    const opts = v.options ?? [];
    if (!opts.length) out.push({ path: 'validation.options', message: 'A select field needs at least one option' });
    else if (opts.length > OPTIONS_MAX) out.push({ path: 'validation.options', message: `At most ${OPTIONS_MAX} options` });
    else if (new Set(opts.map((o) => o.value)).size !== opts.length) out.push({ path: 'validation.options', message: 'Option values must be unique' });
  } else if (v.options !== undefined) out.push({ path: 'validation.options', message: 'options apply to select (enum) fields only' });
  if (v.lookup !== undefined && def.type !== 'lookup') out.push({ path: 'validation.lookup', message: 'lookup applies to lookup fields only' });
  if (!out.length && def.defaultValue !== undefined && def.defaultValue !== null) {
    const f: FieldDef = { key: def.key, label: 'The default value', type: def.type, multi: def.multi, required: false, retired: false, validation: v };
    const n = normalizeFieldValue(f, def.defaultValue);
    if (n.error) out.push({ path: 'defaultValue', message: n.error.message });
  }
  return out;
}
