import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { cx } from '../utils';
import { Icon } from './Icon';
import { ComboBox, Option } from './Pickers';

/**
 * DynamicForm (UI plan 2.1, T4.40): a form built at runtime from template field definitions. Every D-21 field type
 * (text and long text, number, money, date, datetime, boolean, single and multi select, lookup, user reference),
 * client validation from the definition (required, regex, min/max) with inline errors linked by
 * `aria-describedby`, server (422) errors mapped onto the fields, and an error summary after a failed submit.
 *
 * Native inputs carry the labels, ids and ARIA wiring; the user reference uses the React Aria ComboBox. The state
 * lives in `useDynamicForm` so the caller owns submit, reset and server errors.
 */

/* ---------------------------------------------------------------- definitions */

export const DYNAMIC_FIELD_TYPES = ['text', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'lookup', 'user'] as const;
export type DynamicFieldType = (typeof DYNAMIC_FIELD_TYPES)[number];

export interface DynamicFieldValidation {
  regex?: string | null;
  min?: number | null;
  max?: number | null;
  enum?: string[] | null;
  currency?: string | null;
}

/** A field definition (structurally the API's `TemplateField`). */
export interface DynamicField {
  key: string;
  label: string;
  type: DynamicFieldType;
  required?: boolean;
  multi?: boolean;
  multiline?: boolean;
  description?: string | null;
  validation?: DynamicFieldValidation;
  /** Retired fields are not edited; the read view still shows their value. */
  retired?: boolean;
}

export interface MoneyAmount {
  amount: string;
  currency: string;
}

export interface PrincipalOption {
  id: string;
  displayName: string;
  /** Second line in the picker (e.g. the email). */
  secondary?: string | null;
}

/** Values on the wire (structurally the API's `MetadataValues`). */
export type WireScalar = string | number | boolean | MoneyAmount | PrincipalOption;
export type WireValue = WireScalar | WireScalar[] | null;
export type WireValues = Record<string, WireValue>;

/** What the inputs hold while editing (numbers stay strings until they parse). */
export type DraftValue = string | boolean | string[] | MoneyAmount | PrincipalOption | PrincipalOption[] | null;
export type DraftValues = Record<string, DraftValue>;

/* ---------------------------------------------------------------- messages */

export interface DynamicFormMessages {
  required: (label: string) => string;
  pattern: (label: string, pattern: string) => string;
  number: (label: string) => string;
  amount: (label: string) => string;
  min: (label: string, min: number) => string;
  max: (label: string, max: number) => string;
  minLength: (label: string, min: number) => string;
  maxLength: (label: string, max: number) => string;
  date: (label: string) => string;
  datetime: (label: string) => string;
  option: (label: string) => string;
  /** Heading of the error summary. */
  summary: (count: number) => string;
  yes: string;
  no: string;
  /** Placeholder option of a single select / empty value in the read view. */
  none: string;
  noMatch: string;
  /** Accessible name of the button removing a selected user. */
  remove: (name: string) => string;
  /** Suffix of retired fields in the read view. */
  retired: string;
}

export const DEFAULT_FORM_MESSAGES: DynamicFormMessages = {
  required: (l) => `${l} is required.`,
  pattern: (l, p) => `${l} does not match the expected format (${p}).`,
  number: (l) => `${l} must be a number.`,
  amount: (l) => `${l} must be an amount, e.g. 1240.50.`,
  min: (l, n) => `${l} must be at least ${n}.`,
  max: (l, n) => `${l} must be at most ${n}.`,
  minLength: (l, n) => `${l} needs at least ${n} characters.`,
  maxLength: (l, n) => `${l} allows at most ${n} characters.`,
  date: (l) => `${l} must be a date.`,
  datetime: (l) => `${l} must be a date and time.`,
  option: (l) => `Choose one of the options for ${l}.`,
  summary: (n) => (n === 1 ? 'There is 1 problem' : `There are ${n} problems`),
  yes: 'Yes',
  no: 'No',
  none: '—',
  noMatch: 'No matches',
  remove: (name) => `Remove ${name}`,
  retired: 'retired',
};

/* ---------------------------------------------------------------- conversions */

const pad = (n: number) => String(n).padStart(2, '0');
const DECIMAL = /^-?\d+(\.\d+)?$/;
const AMOUNT = /^-?\d+(\.\d{1,4})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "1 240,50" → "1240.50"; returns the input when it does not look like a number. */
function normalizeDecimal(s: string): string {
  const t = s.trim().replace(/[\s\u00a0\u202f]/g, '');
  return /^-?\d+,\d+$/.test(t) ? t.replace(',', '.') : t;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const asPrincipal = (v: unknown): PrincipalOption | null =>
  isObject(v) && typeof v.id === 'string' ? { id: v.id, displayName: typeof v.displayName === 'string' && v.displayName ? v.displayName : v.id } : null;

/** ISO date-time → the `datetime-local` input value in the browser's zone. */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function currencyOf(field: DynamicField): string {
  return field.validation?.currency || 'EUR';
}

/** The input state for a stored value. */
export function toDraft(field: DynamicField, v: WireValue | undefined): DraftValue {
  switch (field.type) {
    case 'text':
    case 'lookup':
    case 'date':
      return typeof v === 'string' ? v : '';
    case 'number':
      return typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
    case 'money':
      return isObject(v) && typeof v.amount === 'string'
        ? { amount: v.amount, currency: typeof v.currency === 'string' ? v.currency : currencyOf(field) }
        : { amount: '', currency: currencyOf(field) };
    case 'datetime':
      return typeof v === 'string' ? toLocalInput(v) : '';
    case 'boolean':
      return v === true;
    case 'enum': {
      const list = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [];
      return field.multi ? list : (list[0] ?? '');
    }
    case 'user': {
      const list = (Array.isArray(v) ? v : v != null ? [v] : []).map(asPrincipal).filter((p): p is PrincipalOption => !!p);
      return field.multi ? list : (list[0] ?? null);
    }
  }
}

/** The stored value for an input state (call after validation). */
export function fromDraft(field: DynamicField, d: DraftValue): WireValue {
  switch (field.type) {
    case 'text':
    case 'lookup': {
      const s = typeof d === 'string' ? (field.multiline ? d.replace(/\s+$/, '') : d.trim()) : '';
      return s ? s : null;
    }
    case 'date':
      return typeof d === 'string' && d ? d : null;
    case 'number': {
      const s = typeof d === 'string' ? normalizeDecimal(d) : '';
      return s && DECIMAL.test(s) ? Number(s) : null;
    }
    case 'money': {
      const m = d as MoneyAmount | null;
      const amount = m ? normalizeDecimal(m.amount) : '';
      return amount ? { amount, currency: m!.currency || currencyOf(field) } : null;
    }
    case 'datetime': {
      if (typeof d !== 'string' || !d) return null;
      const t = new Date(d);
      return Number.isNaN(t.getTime()) ? null : t.toISOString();
    }
    case 'boolean':
      return d === true;
    case 'enum':
      if (field.multi) return Array.isArray(d) && d.length ? (d as string[]) : null;
      return typeof d === 'string' && d ? d : null;
    case 'user':
      if (field.multi) return Array.isArray(d) && d.length ? (d as PrincipalOption[]).map((p) => ({ id: p.id, displayName: p.displayName })) : null;
      return isObject(d) ? { id: (d as PrincipalOption).id, displayName: (d as PrincipalOption).displayName } : null;
  }
}

export function toDraftValues(fields: readonly DynamicField[], values: WireValues): DraftValues {
  const out: DraftValues = {};
  for (const f of fields) out[f.key] = toDraft(f, values[f.key]);
  return out;
}

/** Wire values of the fields being edited (retired fields are left out: the server keeps them). */
export function fromDraftValues(fields: readonly DynamicField[], draft: DraftValues): WireValues {
  const out: WireValues = {};
  for (const f of fields) if (!f.retired) out[f.key] = fromDraft(f, draft[f.key] ?? null);
  return out;
}

function isDraftEmpty(field: DynamicField, d: DraftValue | undefined): boolean {
  if (d === null || d === undefined) return true;
  if (field.type === 'boolean') return false;
  if (typeof d === 'string') return d.trim() === '';
  if (Array.isArray(d)) return d.length === 0;
  if (field.type === 'money') return (d as MoneyAmount).amount.trim() === '';
  return false;
}

function testPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(`^(?:${pattern})$`).test(value);
  } catch {
    return true; // an invalid pattern is the admin's problem (the template editor refuses it); never block the user
  }
}

/** Client validation of one field from its definition; null when valid. */
export function validateField(field: DynamicField, d: DraftValue | undefined, m: DynamicFormMessages = DEFAULT_FORM_MESSAGES): string | null {
  if (field.retired) return null;
  const label = field.label;
  if (isDraftEmpty(field, d)) return field.required ? m.required(label) : null;
  const { regex, min, max, enum: options } = field.validation ?? {};
  switch (field.type) {
    case 'text':
    case 'lookup': {
      const s = fromDraft(field, d ?? null) as string;
      if (regex && !testPattern(regex, s)) return m.pattern(label, regex);
      if (min != null && s.length < min) return m.minLength(label, min);
      if (max != null && s.length > max) return m.maxLength(label, max);
      return null;
    }
    case 'number':
    case 'money': {
      const raw = normalizeDecimal(field.type === 'money' ? (d as MoneyAmount).amount : (d as string));
      if (!(field.type === 'money' ? AMOUNT : DECIMAL).test(raw)) return field.type === 'money' ? m.amount(label) : m.number(label);
      const n = Number(raw);
      if (min != null && n < min) return m.min(label, min);
      if (max != null && n > max) return m.max(label, max);
      return null;
    }
    case 'date':
      return DATE.test(d as string) && !Number.isNaN(Date.parse(d as string)) ? null : m.date(label);
    case 'datetime':
      return Number.isNaN(new Date(d as string).getTime()) ? m.datetime(label) : null;
    case 'enum': {
      const list = Array.isArray(d) ? (d as string[]) : [d as string];
      return options && list.some((v) => !options.includes(v)) ? m.option(label) : null;
    }
    default:
      return null;
  }
}

export function validateAll(fields: readonly DynamicField[], draft: DraftValues, m: DynamicFormMessages = DEFAULT_FORM_MESSAGES): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const e = validateField(f, draft[f.key], m);
    if (e) errors[f.key] = e;
  }
  return errors;
}

/* ---------------------------------------------------------------- read view formatting */

/** A stored value as text for the read view, the history and the conflict comparison. */
export function formatFieldValue(field: Pick<DynamicField, 'type'> | null, v: WireValue | undefined, locale: string, m: DynamicFormMessages = DEFAULT_FORM_MESSAGES): string {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) return m.none;
  if (Array.isArray(v)) return v.map((x) => formatFieldValue(field, x, locale, m)).join(', ');
  const type = field?.type;
  try {
    if (typeof v === 'boolean') return v ? m.yes : m.no;
    if (typeof v === 'number') return new Intl.NumberFormat(locale).format(v);
    if (isObject(v) && typeof v.amount === 'string') {
      const n = Number(v.amount);
      return Number.isFinite(n) ? new Intl.NumberFormat(locale, { style: 'currency', currency: String(v.currency || 'EUR') }).format(n) : `${v.amount} ${String(v.currency)}`;
    }
    if (isObject(v) && typeof v.id === 'string') return typeof v.displayName === 'string' && v.displayName ? v.displayName : v.id;
    if (typeof v === 'string' && (type === 'date' || (!type && DATE.test(v))) && DATE.test(v))
      return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${v}T00:00:00Z`));
    if (typeof v === 'string' && type === 'datetime' && !Number.isNaN(Date.parse(v)))
      return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(v));
  } catch {
    /* unknown currency or locale: fall through to the raw value */
  }
  return String(v);
}

/* ---------------------------------------------------------------- state */

export interface UseDynamicFormOptions {
  fields: readonly DynamicField[];
  initialValues?: WireValues;
  messages?: Partial<DynamicFormMessages>;
}

export interface DynamicFormState {
  fields: readonly DynamicField[];
  messages: DynamicFormMessages;
  values: DraftValues;
  errors: Record<string, string>;
  /** True once a submit failed (client or server): the error summary is shown. */
  showSummary: boolean;
  /** Increments whenever the summary should take focus. */
  summaryFocus: number;
  isDirty: boolean;
  setValue: (key: string, value: DraftValue) => void;
  /** Validates one field (on blur). */
  touch: (key: string) => void;
  /** Validates every field; returns the errors (empty when valid). */
  validate: () => Record<string, string>;
  /** Shows server errors (field key → message), e.g. from a 422; focuses the summary. */
  setServerErrors: (errors: Record<string, string>) => void;
  /** Back to `values` (default: the initial values), errors cleared. */
  reset: (values?: WireValues) => void;
  /** The wire values of the editable fields. */
  toWire: () => WireValues;
}

/** Form state for `DynamicForm`. Remount (React `key`) when the field list changes, e.g. on a template change. */
export function useDynamicForm({ fields, initialValues, messages }: UseDynamicFormOptions): DynamicFormState {
  const m = useMemo(() => ({ ...DEFAULT_FORM_MESSAGES, ...messages }), [messages]);
  const [baseline, setBaseline] = useState(() => toDraftValues(fields, initialValues ?? {}));
  const [values, setValues] = useState<DraftValues>(baseline);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [showSummary, setShowSummary] = useState(false);
  const [summaryFocus, setSummaryFocus] = useState(0);
  const byKey = useMemo(() => new Map(fields.map((f) => [f.key, f])), [fields]);

  const setValue = useCallback(
    (key: string, value: DraftValue) => {
      setValues((prev) => ({ ...prev, [key]: value }));
      // Once a field shows an error, re-check it on every change so the message goes away as soon as it is fixed.
      setErrors((prev) => {
        if (!(key in prev)) return prev;
        const f = byKey.get(key);
        const e = f ? validateField(f, value, m) : null;
        const next = { ...prev };
        if (e) next[key] = e;
        else delete next[key];
        return next;
      });
    },
    [byKey, m],
  );

  const valuesRef = useRef(values);
  valuesRef.current = values;
  const touch = useCallback(
    (key: string) => {
      const f = byKey.get(key);
      if (!f) return;
      const e = validateField(f, valuesRef.current[key], m);
      setErrors((prev) => {
        if ((prev[key] ?? null) === e) return prev;
        const next = { ...prev };
        if (e) next[key] = e;
        else delete next[key];
        return next;
      });
    },
    [byKey, m],
  );

  const validate = useCallback(() => {
    const e = validateAll(fields, values, m);
    setErrors(e);
    if (Object.keys(e).length) {
      setShowSummary(true);
      setSummaryFocus((n) => n + 1);
    } else setShowSummary(false);
    return e;
  }, [fields, values, m]);

  const setServerErrors = useCallback((e: Record<string, string>) => {
    setErrors((prev) => ({ ...prev, ...e }));
    if (Object.keys(e).length) {
      setShowSummary(true);
      setSummaryFocus((n) => n + 1);
    }
  }, []);

  const reset = useCallback(
    (wire?: WireValues) => {
      const next = wire ? toDraftValues(fields, wire) : baseline;
      if (wire) setBaseline(next);
      setValues(next);
      setErrors({});
      setShowSummary(false);
    },
    [fields, baseline],
  );

  const toWire = useCallback(() => fromDraftValues(fields, values), [fields, values]);
  const isDirty = useMemo(() => JSON.stringify(fromDraftValues(fields, values)) !== JSON.stringify(fromDraftValues(fields, baseline)), [fields, values, baseline]);

  return { fields, messages: m, values, errors, showSummary, summaryFocus, isDirty, setValue, touch, validate, setServerErrors, reset, toWire };
}

/* ---------------------------------------------------------------- rendering */

const inputClass = (invalid: boolean, extra?: string) =>
  cx(
    'h-control px-2 rounded-control border bg-surface text-ink text-sm placeholder:text-muted w-full min-w-0',
    invalid ? 'border-danger border-2' : 'border-control',
    extra,
  );

interface ShellProps {
  field: DynamicField;
  inputId: string;
  error?: string;
  children: (aria: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true; 'aria-required'?: true }) => ReactNode;
  /** Extra ids for aria-describedby (e.g. the currency). */
  describedBy?: string[];
  after?: ReactNode;
}

function FieldShell({ field, inputId, error, children, describedBy = [], after }: ShellProps) {
  const descId = field.description ? `${inputId}-desc` : undefined;
  const errId = error ? `${inputId}-error` : undefined;
  const ids = [descId, ...describedBy, errId].filter(Boolean).join(' ') || undefined;
  return (
    <div data-field={field.key} className="flex flex-col gap-1 min-w-0">
      <label htmlFor={inputId} className="text-sm font-medium text-ink">
        {field.label}
        {field.required && (
          <span aria-hidden="true" className="text-danger">
            {' '}
            *
          </span>
        )}
      </label>
      {children({ id: inputId, 'aria-describedby': ids, ...(error ? { 'aria-invalid': true as const } : {}), ...(field.required ? { 'aria-required': true as const } : {}) })}
      {after}
      {field.description && (
        <p id={descId} className="m-0 text-xs text-muted">
          {field.description}
        </p>
      )}
      <FieldErrorText id={errId} error={error} />
    </div>
  );
}

function FieldErrorText({ id, error }: { id?: string; error?: string }) {
  if (!error) return null;
  return (
    <p id={id} className="m-0 text-xs text-danger flex items-start gap-1">
      <Icon name="alert" size={12} className="mt-0.5 shrink-0" />
      <span>{error}</span>
    </p>
  );
}

export interface DynamicFieldInputProps {
  field: DynamicField;
  value: DraftValue;
  error?: string;
  inputId: string;
  messages: DynamicFormMessages;
  onChange: (value: DraftValue) => void;
  onBlur: () => void;
  searchPrincipals?: (q: string, signal: AbortSignal) => Promise<PrincipalOption[]>;
}

/** One field of the form (exported for previews and the review workbench). */
export function DynamicFieldInput({ field, value, error, inputId, messages, onChange, onBlur, searchPrincipals }: DynamicFieldInputProps) {
  const invalid = !!error;
  switch (field.type) {
    case 'text':
    case 'lookup': {
      const listId = field.type === 'lookup' && field.validation?.enum?.length ? `${inputId}-list` : undefined;
      return (
        <FieldShell field={field} inputId={inputId} error={error}>
          {(aria) =>
            field.multiline && field.type === 'text' ? (
              <textarea
                {...aria}
                rows={4}
                value={(value as string) ?? ''}
                onChange={(e) => onChange(e.target.value)}
                onBlur={onBlur}
                className={inputClass(invalid, 'h-auto py-1.5 resize-y')}
              />
            ) : (
              <>
                <input
                  {...aria}
                  type="text"
                  list={listId}
                  autoComplete="off"
                  value={(value as string) ?? ''}
                  onChange={(e) => onChange(e.target.value)}
                  onBlur={onBlur}
                  className={inputClass(invalid)}
                />
                {listId && (
                  <datalist id={listId}>
                    {field.validation!.enum!.map((o) => (
                      <option key={o} value={o} />
                    ))}
                  </datalist>
                )}
              </>
            )
          }
        </FieldShell>
      );
    }
    case 'number':
      return (
        <FieldShell field={field} inputId={inputId} error={error}>
          {(aria) => (
            <input
              {...aria}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={(value as string) ?? ''}
              onChange={(e) => onChange(e.target.value)}
              onBlur={onBlur}
              className={inputClass(invalid, 'tabular-nums')}
            />
          )}
        </FieldShell>
      );
    case 'money': {
      const money = (value as MoneyAmount | null) ?? { amount: '', currency: currencyOf(field) };
      const curId = `${inputId}-currency`;
      return (
        <FieldShell field={field} inputId={inputId} error={error} describedBy={[curId]}>
          {(aria) => (
            <div className="flex items-center gap-2">
              <input
                {...aria}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={money.amount}
                onChange={(e) => onChange({ ...money, amount: e.target.value })}
                onBlur={onBlur}
                className={inputClass(invalid, 'tabular-nums text-right')}
              />
              <span id={curId} className="label-mono text-muted">
                {money.currency}
              </span>
            </div>
          )}
        </FieldShell>
      );
    }
    case 'date':
    case 'datetime':
      return (
        <FieldShell field={field} inputId={inputId} error={error}>
          {(aria) => (
            <input
              {...aria}
              type={field.type === 'date' ? 'date' : 'datetime-local'}
              value={(value as string) ?? ''}
              onChange={(e) => onChange(e.target.value)}
              onBlur={onBlur}
              className={inputClass(invalid)}
            />
          )}
        </FieldShell>
      );
    case 'boolean': {
      const descId = field.description ? `${inputId}-desc` : undefined;
      const errId = error ? `${inputId}-error` : undefined;
      return (
        <div data-field={field.key} className="flex flex-col gap-1">
          <label className="inline-flex items-center gap-2 text-sm text-ink cursor-pointer min-h-6 w-fit">
            <input
              id={inputId}
              type="checkbox"
              checked={value === true}
              onChange={(e) => onChange(e.target.checked)}
              onBlur={onBlur}
              aria-describedby={[descId, errId].filter(Boolean).join(' ') || undefined}
              aria-invalid={invalid || undefined}
              className="w-4 h-4 accent-[var(--color-ink)]"
            />
            <span className="font-medium">{field.label}</span>
          </label>
          {field.description && (
            <p id={descId} className="m-0 text-xs text-muted">
              {field.description}
            </p>
          )}
          <FieldErrorText id={errId} error={error} />
        </div>
      );
    }
    case 'enum': {
      const options = field.validation?.enum ?? [];
      if (!field.multi) {
        return (
          <FieldShell field={field} inputId={inputId} error={error}>
            {(aria) => (
              <select {...aria} value={(value as string) ?? ''} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} className={inputClass(invalid, 'cursor-pointer')}>
                <option value="">{messages.none}</option>
                {options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            )}
          </FieldShell>
        );
      }
      const selected = new Set(Array.isArray(value) ? (value as string[]) : []);
      const descId = field.description ? `${inputId}-desc` : undefined;
      const errId = error ? `${inputId}-error` : undefined;
      return (
        <fieldset
          data-field={field.key}
          id={inputId}
          tabIndex={-1}
          aria-describedby={[descId, errId].filter(Boolean).join(' ') || undefined}
          className="m-0 p-0 border-0 flex flex-col gap-1 min-w-0 outline-none"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onBlur();
          }}
        >
          <legend className="p-0 mb-1 text-sm font-medium text-ink">
            {field.label}
            {field.required && (
              <span aria-hidden="true" className="text-danger">
                {' '}
                *
              </span>
            )}
          </legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {options.map((o) => (
              <label key={o} className="inline-flex items-center gap-2 text-sm text-ink cursor-pointer min-h-6">
                <input
                  type="checkbox"
                  checked={selected.has(o)}
                  onChange={(e) => onChange(options.filter((x) => (x === o ? e.target.checked : selected.has(x))))}
                  aria-invalid={invalid || undefined}
                  className="w-4 h-4 accent-[var(--color-ink)]"
                />
                {o}
              </label>
            ))}
          </div>
          {field.description && (
            <p id={descId} className="m-0 text-xs text-muted">
              {field.description}
            </p>
          )}
          <FieldErrorText id={errId} error={error} />
        </fieldset>
      );
    }
    case 'user':
      return <PrincipalField field={field} value={value} error={error} inputId={inputId} messages={messages} onChange={onChange} onBlur={onBlur} search={searchPrincipals} />;
  }
}

/* ---------------------------------------------------------------- user reference */

function PrincipalField({
  field,
  value,
  error,
  inputId,
  messages,
  onChange,
  onBlur,
  search,
}: Omit<DynamicFieldInputProps, 'searchPrincipals'> & { search?: (q: string, signal: AbortSignal) => Promise<PrincipalOption[]> }) {
  const multi = !!field.multi;
  const chosen: PrincipalOption[] = useMemo(
    () => (multi ? ((value as PrincipalOption[] | null) ?? []) : value ? [value as PrincipalOption] : []),
    [multi, value],
  );
  const single = !multi ? chosen[0] : undefined;
  const [input, setInput] = useState(single?.displayName ?? '');
  const [results, setResults] = useState<PrincipalOption[]>([]);
  useEffect(() => {
    if (!search) return;
    const ctrl = new AbortController();
    const q = input.trim();
    if (single && q === single.displayName) return;
    const handle = setTimeout(() => {
      search(q, ctrl.signal).then(
        (r) => setResults(r),
        () => undefined,
      );
    }, 150);
    return () => {
      clearTimeout(handle);
      ctrl.abort();
    };
  }, [input, search, single]);
  const items = useMemo(() => {
    const map = new Map<string, PrincipalOption>();
    for (const p of [...(single ? [single] : []), ...results]) if (!multi || !chosen.some((c) => c.id === p.id)) map.set(p.id, p);
    return [...map.values()];
  }, [results, single, multi, chosen]);
  return (
    <div data-field={field.key} className="flex flex-col gap-1 min-w-0">
      {multi && chosen.length > 0 && (
        <ul aria-label={field.label} className="m-0 p-0 list-none flex flex-wrap gap-1 order-2">
          {chosen.map((p) => (
            <li key={p.id} className="inline-flex items-center gap-1 pl-2 pr-0.5 h-6 rounded-control bg-selected text-sm text-ink">
              {p.displayName}
              <button
                type="button"
                aria-label={messages.remove(p.displayName)}
                onClick={() => onChange(chosen.filter((c) => c.id !== p.id))}
                className="inline-flex items-center justify-center w-6 h-6 rounded-control text-muted hover:text-ink cursor-pointer"
              >
                <Icon name="close" size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <ComboBox<PrincipalOption>
        id={inputId}
        label={field.label}
        isRequired={field.required}
        isInvalid={!!error}
        errorMessage={error}
        validationBehavior="aria"
        description={field.description ?? undefined}
        items={items}
        inputValue={input}
        allowsEmptyCollection
        menuTrigger="focus"
        emptyText={messages.noMatch}
        selectedKey={single?.id ?? null}
        onInputChange={(v) => {
          setInput(v);
          if (!multi && v === '' && single) onChange(null);
        }}
        onSelectionChange={(key) => {
          if (key === null) return;
          const p = items.find((i) => i.id === key);
          if (!p) return;
          if (multi) {
            onChange([...chosen, p]);
            setInput('');
          } else {
            onChange(p);
            setInput(p.displayName);
          }
        }}
        onBlur={onBlur}
        className="order-1"
      >
        {(p) => (
          <Option id={p.id} textValue={p.displayName}>
            <span className="flex flex-col">
              <span>{p.displayName}</span>
              {p.secondary && <span className="text-xs text-muted">{p.secondary}</span>}
            </span>
          </Option>
        )}
      </ComboBox>
    </div>
  );
}

/* ---------------------------------------------------------------- form */

export interface DynamicFormProps {
  form: DynamicFormState;
  /** Called with the wire values when the client validation passes. */
  onSubmit: (values: WireValues) => void;
  /** Form element id (buttons outside the form can use `form={id}`). */
  id?: string;
  'aria-label'?: string;
  searchPrincipals?: (q: string, signal: AbortSignal) => Promise<PrincipalOption[]>;
  /** Buttons and other content after the fields. */
  children?: ReactNode;
  className?: string;
  /** Two columns on wide containers (`md` and up). */
  columns?: 1 | 2;
}

/** The form: summary of errors (after a failed submit), one control per active field, then `children`. */
export function DynamicForm({ form, onSubmit, id, searchPrincipals, children, className, columns = 1, ...rest }: DynamicFormProps) {
  const autoId = useId();
  const formId = id ?? `df${autoId.replace(/:/g, '')}`;
  const summaryRef = useRef<HTMLDivElement>(null);
  const active = form.fields.filter((f) => !f.retired);
  const errorKeys = active.map((f) => f.key).filter((k) => form.errors[k]);
  const fieldId = (key: string) => `${formId}-${key}`;

  useEffect(() => {
    if (form.summaryFocus > 0) summaryRef.current?.focus();
  }, [form.summaryFocus]);

  const focusField = (key: string) => {
    const root = summaryRef.current?.closest('form');
    const el = root?.querySelector<HTMLElement>(`[data-field="${CSS.escape(key)}"] :is(input, select, textarea)`);
    el?.focus();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errors = form.validate();
    if (Object.keys(errors).length === 0) onSubmit(form.toWire());
  };

  return (
    <form id={formId} noValidate onSubmit={submit} aria-label={rest['aria-label']} className={cx('flex flex-col gap-4', className)}>
      <div
        ref={summaryRef}
        tabIndex={-1}
        hidden={!form.showSummary || errorKeys.length === 0}
        aria-labelledby={`${formId}-summary`}
        className="border-2 border-danger rounded-control bg-danger-tint p-3 outline-none focus-visible:outline-2 focus-visible:outline-ink"
      >
        <h3 id={`${formId}-summary`} className="m-0 mb-1 text-sm font-semibold text-danger">
          {form.messages.summary(errorKeys.length)}
        </h3>
        <ul className="m-0 pl-4 text-sm">
          {errorKeys.map((k) => (
            <li key={k}>
              <a
                href={`#${fieldId(k)}`}
                onClick={(e) => {
                  e.preventDefault();
                  focusField(k);
                }}
                className="text-danger underline"
              >
                {form.errors[k]}
              </a>
            </li>
          ))}
        </ul>
      </div>
      <div className={cx('grid gap-4', columns === 2 && 'md:grid-cols-2')}>
        {active.map((f) => (
          <div key={f.key} className={cx(columns === 2 && (f.multiline || (f.type === 'enum' && f.multi)) && 'md:col-span-2')}>
            <DynamicFieldInput
              field={f}
              value={form.values[f.key] ?? null}
              error={form.errors[f.key]}
              inputId={fieldId(f.key)}
              messages={form.messages}
              onChange={(v) => form.setValue(f.key, v)}
              onBlur={() => form.touch(f.key)}
              searchPrincipals={searchPrincipals}
            />
          </div>
        ))}
      </div>
      {children}
    </form>
  );
}

/* ---------------------------------------------------------------- read view */

export interface DynamicFieldsViewProps {
  fields: readonly DynamicField[];
  values: WireValues;
  locale: string;
  messages?: Partial<DynamicFormMessages>;
  className?: string;
  /** Extra text shown under a value, by field key (e.g. where the value came from and its confidence). */
  annotations?: Readonly<Record<string, ReactNode>>;
}

/** Read-only values (`dl`): the active fields, plus retired ones that still hold a value. */
export function DynamicFieldsView({ fields, values, locale, messages, className, annotations }: DynamicFieldsViewProps) {
  const m = { ...DEFAULT_FORM_MESSAGES, ...messages };
  const shown = fields.filter((f) => !f.retired || !isDraftEmpty(f, toDraft(f, values[f.key])));
  return (
    <dl className={cx('grid grid-cols-[minmax(6rem,max-content)_1fr] gap-x-4 gap-y-2 m-0', className)}>
      {shown.map((f) => (
        <div key={f.key} className="contents" data-field={f.key}>
          <dt className="label-mono text-muted pt-0.5">
            {f.label}
            {f.retired && <span className="normal-case tracking-normal"> ({m.retired})</span>}
          </dt>
          <dd className={cx('m-0 break-words', values[f.key] == null ? 'text-muted' : 'text-ink', f.multiline && 'whitespace-pre-wrap')}>
            {formatFieldValue(f, values[f.key], locale, m)}
            {annotations?.[f.key] != null && (
              <span className="block text-xs text-muted" data-testid={`field-provenance-${f.key}`}>
                {annotations[f.key]}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
