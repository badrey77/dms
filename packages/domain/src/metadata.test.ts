import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FIELD_TYPES,
  KEY_RE,
  LONGTEXT_MAX,
  MULTI_MAX,
  TEXT_MAX,
  checkFieldDefinition,
  compileFieldRegex,
  isValidDate,
  isValidDateTime,
  normalizeFieldValue,
  normalizeScalar,
  sameValue,
  suggestKey,
  validateMetadata,
  type FieldDef,
  type FieldType,
  type FieldValidation,
} from './metadata.js';

const field = (key: string, type: FieldType, extra: Partial<FieldDef> = {}, validation: FieldValidation = {}): FieldDef => ({
  key,
  label: key,
  type,
  required: false,
  multi: false,
  retired: false,
  validation,
  ...extra,
});

const INVOICE: FieldDef[] = [
  field('invoice_no', 'text', { label: 'Invoice no', required: true }, { regex: 'INV-\\d+' }),
  field('vendor', 'text', { label: 'Vendor' }),
  field('amount', 'money', { label: 'Amount' }, { currency: 'EUR', min: 0 }),
  field('date', 'date', { label: 'Date', required: true }),
  field('old', 'text', { label: 'Old', retired: true }),
];

const err = (f: FieldDef, raw: unknown) => normalizeFieldValue(f, raw).error?.code;
const val = (f: FieldDef, raw: unknown) => normalizeFieldValue(f, raw).value;

describe('validateMetadata (T4.02)', () => {
  it('the demo: "4471" fails the regex, "INV-4471" passes; required and unknown fields', () => {
    const bad = validateMetadata(INVOICE, { invoice_no: '4471', date: '2026-10-01', amount: 1250.5 });
    expect(bad.errors).toEqual([{ field: 'invoice_no', code: 'pattern', message: 'Invoice no must match INV-\\d+' }]);
    const ok = validateMetadata(INVOICE, { invoice_no: ' INV-4471 ', date: '2026-10-01', amount: 1250.5 });
    expect(ok.errors).toEqual([]);
    expect(ok.values).toEqual({ invoice_no: 'INV-4471', vendor: null, amount: { amount: 1250.5, currency: 'EUR' }, date: '2026-10-01' });
    const missing = validateMetadata(INVOICE, { nope: 1, old: 'x' });
    expect(missing.errors.map((e) => `${e.field}:${e.code}`)).toEqual(['nope:unknown_field', 'old:retired', 'invoice_no:required', 'date:required']);
    expect(validateMetadata(INVOICE, { old: null }, { skipRequired: true }).errors).toEqual([]);
  });

  it('collects user ids of user fields', () => {
    const u = '0190a0a0-0000-7000-8000-000000000001';
    const fields = [field('owner', 'user'), field('watchers', 'user', { multi: true })];
    const r = validateMetadata(fields, { owner: u.toUpperCase(), watchers: [u, u] });
    expect(r.values).toEqual({ owner: u, watchers: [u] });
    expect(r.userIds).toEqual([u]);
    expect(err(fields[0]!, 'bob')).toBe('type');
  });
});

describe('normalizeScalar per type', () => {
  it('text, longtext, lookup', () => {
    const t = field('t', 'text', {}, { minLength: 2, maxLength: 5 });
    expect(err(t, 'a')).toBe('min_length');
    expect(err(t, 'abcdef')).toBe('max_length');
    expect(err(t, 3)).toBe('type');
    expect(val(t, ' ab ')).toBe('ab');
    expect(err(field('t', 'text'), 'x'.repeat(TEXT_MAX + 1))).toBe('max_length');
    expect(val(field('t', 'longtext'), 'x'.repeat(TEXT_MAX + 1))).toHaveLength(TEXT_MAX + 1);
    expect(err(field('t', 'longtext', {}, { maxLength: LONGTEXT_MAX * 2 }), 'x'.repeat(LONGTEXT_MAX + 1))).toBe('max_length');
    expect(val(field('l', 'lookup'), 'V-1')).toBe('V-1');
    // An invalid stored regex never blocks input.
    expect(val(field('t', 'text', {}, { regex: '(' }), 'x')).toBe('x');
  });

  it('number', () => {
    const n = field('n', 'number', {}, { min: 0, max: 10, decimals: 1 });
    expect(val(n, 2.5)).toBe(2.5);
    expect(val(n, ' 3 ')).toBe(3);
    expect(err(n, -1)).toBe('min');
    expect(err(n, 11)).toBe('max');
    expect(err(n, 1.25)).toBe('decimals');
    expect(err(n, 'abc')).toBe('type');
    expect(err(n, Number.POSITIVE_INFINITY)).toBe('type');
    expect(err(n, true)).toBe('type');
    expect(err(field('n', 'number', {}, { decimals: 0 }), 1.5)).toBe('decimals');
    expect(normalizeScalar(field('n', 'number', {}, { decimals: 0 }), 1.5)).toMatchObject({ message: 'n must be a whole number' });
    expect(err(field('n', 'number', {}, { decimals: 2 }), 1e-7)).toBe('decimals');
  });

  it('money', () => {
    const eur = field('m', 'money', {}, { currency: 'EUR', min: 0, max: 1000 });
    expect(val(eur, 12.5)).toEqual({ amount: 12.5, currency: 'EUR' });
    expect(val(eur, { amount: '12.50' })).toEqual({ amount: 12.5, currency: 'EUR' });
    expect(val(eur, { amount: 1, currency: null })).toEqual({ amount: 1, currency: 'EUR' });
    expect(err(eur, { amount: 1, currency: 'USD' })).toBe('currency');
    expect(err(eur, 1.234)).toBe('decimals');
    expect(err(eur, -1)).toBe('min');
    expect(err(eur, { amount: 'x' })).toBe('type');
    const any = field('m', 'money');
    expect(err(any, 5)).toBe('currency');
    expect(err(any, { amount: 5, currency: 'eur' })).toBe('currency');
    expect(val(any, { amount: 5, currency: 'CHF' })).toEqual({ amount: 5, currency: 'CHF' });
  });

  it('date and datetime', () => {
    const d = field('d', 'date', {}, { min: '2026-01-01', max: '2026-12-31' });
    expect(val(d, '2026-02-28')).toBe('2026-02-28');
    expect(err(d, '2026-02-30')).toBe('type');
    expect(err(d, '2025-12-31')).toBe('min');
    expect(err(d, '2027-01-01')).toBe('max');
    expect(err(d, 20260101)).toBe('type');
    const dt = field('t', 'datetime', {}, { min: '2026-01-01T00:00:00Z', max: '2026-12-31T23:59:59Z' });
    expect(val(dt, '2026-05-01T10:00:00+02:00')).toBe('2026-05-01T08:00:00.000Z');
    expect(err(dt, '2026-05-01T10:00:00')).toBe('type');
    expect(err(dt, '2025-05-01T10:00Z')).toBe('min');
    expect(err(dt, '2027-05-01T10:00:00.5Z')).toBe('max');
    expect(isValidDate('2024-02-29')).toBe(true);
    expect(isValidDate('2023-02-29')).toBe(false);
    expect(isValidDateTime('2026-13-01T00:00Z')).toBe(false);
  });

  it('boolean and enum', () => {
    const b = field('b', 'boolean');
    expect(val(b, false)).toBe(false);
    expect(err(b, 'true')).toBe('type');
    const e = field('e', 'enum', {}, { options: [{ value: 'paid', label: 'Paid' }] });
    expect(val(e, 'paid')).toBe('paid');
    expect(err(e, 'open')).toBe('option');
    expect(err(e, 1)).toBe('type');
    expect(err(field('e', 'enum'), 'x')).toBe('option');
  });
});

describe('normalizeFieldValue: empty, multi', () => {
  it('empty inputs are null', () => {
    for (const raw of [undefined, null, '', '  ', []]) expect(normalizeFieldValue(field('t', 'text'), raw)).toEqual({ value: null });
  });

  it('multi fields take arrays, drop empties and duplicates; single fields reject arrays', () => {
    const m = field('m', 'enum', { multi: true }, { options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] });
    expect(val(m, ['a', 'b', 'a', ''])).toEqual(['a', 'b']);
    expect(val(m, 'a')).toEqual(['a']);
    expect(val(m, ['', null])).toBeNull();
    expect(err(m, ['a', 'c'])).toBe('option');
    expect(err(m, Array.from({ length: MULTI_MAX + 1 }, () => 'a'))).toBe('too_many');
    expect(err(field('t', 'text'), ['a'])).toBe('type');
  });
});

describe('checkFieldDefinition (T4.01)', () => {
  const def = (type: FieldType, validation: FieldValidation = {}, extra: { key?: string; multi?: boolean; defaultValue?: unknown } = {}) =>
    checkFieldDefinition({ key: extra.key ?? 'f', type, multi: extra.multi ?? false, validation, defaultValue: extra.defaultValue }).map((p) => p.path);

  it('accepts sensible definitions of every type', () => {
    for (const t of FIELD_TYPES) expect(def(t, t === 'enum' ? { options: [{ value: 'a', label: 'A' }] } : {})).toEqual([]);
    expect(def('text', { regex: 'INV-\\d+', minLength: 1, maxLength: 20 }, { defaultValue: 'INV-1' })).toEqual([]);
    expect(def('money', { currency: 'EUR', min: 0, max: 10, decimals: 2 })).toEqual([]);
    expect(def('date', { min: '2026-01-01', max: '2026-12-31' })).toEqual([]);
    expect(def('datetime', { min: '2026-01-01T00:00Z', max: '2026-12-31T00:00Z' })).toEqual([]);
    expect(def('lookup', { lookup: { connector: 'erp' } })).toEqual([]);
    expect(def('user', {}, { multi: true, defaultValue: null })).toEqual([]);
  });

  it('rejects bad keys, multi on single-value types, bad regexes', () => {
    expect(def('text', {}, { key: 'Bad Key' })).toEqual(['key']);
    expect(def('text', {}, { key: 'name' })).toEqual(['key']);
    expect(def('boolean', {}, { multi: true })).toEqual(['multi']);
    expect(def('number', { regex: 'x' })).toEqual(['validation.regex']);
    expect(def('text', { regex: 'x'.repeat(201) })).toEqual(['validation.regex']);
    expect(def('text', { regex: '(' })).toEqual(['validation.regex']);
    expect(def('text', { regex: '(a+)+' })).toEqual(['validation.regex']);
    expect(def('text', { regex: '(\\d*)*x' })).toEqual(['validation.regex']);
  });

  it('rejects misplaced or inconsistent constraints', () => {
    expect(def('number', { maxLength: 3 })).toEqual(['validation.maxLength']);
    expect(def('text', { minLength: 5, maxLength: 3 })).toEqual(['validation.minLength']);
    expect(def('text', { min: 1 })).toEqual(['validation.min']);
    expect(def('number', { min: 'x', max: Number.NaN })).toEqual(['validation.min', 'validation.max']);
    expect(def('money', { min: 'x' })).toEqual(['validation.min']);
    expect(def('date', { min: '2026-02-30' })).toEqual(['validation.min']);
    expect(def('datetime', { max: 'yesterday' })).toEqual(['validation.max']);
    expect(def('number', { min: 5, max: 1 })).toEqual(['validation.min']);
    expect(def('datetime', { min: '2026-02-01T00:00Z', max: '2026-01-01T00:00Z' })).toEqual(['validation.min']);
    expect(def('text', { decimals: 2 })).toEqual(['validation.decimals']);
    expect(def('number', { currency: 'EUR' })).toEqual(['validation.currency']);
    expect(def('money', { currency: 'euro' })).toEqual(['validation.currency']);
    expect(def('enum')).toEqual(['validation.options']);
    expect(def('enum', { options: Array.from({ length: 501 }, (_, i) => ({ value: String(i), label: String(i) })) })).toEqual(['validation.options']);
    expect(def('enum', { options: [{ value: 'a', label: 'A' }, { value: 'a', label: 'B' }] })).toEqual(['validation.options']);
    expect(def('text', { options: [{ value: 'a', label: 'A' }] })).toEqual(['validation.options']);
    expect(def('text', { lookup: { connector: 'x' } })).toEqual(['validation.lookup']);
    expect(def('number', { min: 0 }, { defaultValue: -1 })).toEqual(['defaultValue']);
  });
});

describe('helpers', () => {
  it('suggestKey', () => {
    expect(suggestKey('Invoice no')).toBe('invoice_no');
    expect(suggestKey('  Montant TTC (€) ')).toBe('montant_ttc');
    expect(suggestKey('Échéance')).toBe('echeance');
    expect(suggestKey('2nd reviewer')).toBe('f_2nd_reviewer');
    expect(suggestKey('!!!')).toBe('field');
    expect(suggestKey('Name')).toBe('name_field');
    fc.assert(fc.property(fc.string(), (s) => KEY_RE.test(suggestKey(s))));
  });

  it('sameValue and compileFieldRegex', () => {
    expect(sameValue({ amount: 1, currency: 'EUR' }, { amount: 1, currency: 'EUR' })).toBe(true);
    expect(sameValue(undefined, null)).toBe(true);
    expect(sameValue(['a'], ['b'])).toBe(false);
    expect(compileFieldRegex('a|b')?.test('ab')).toBe(false);
  });
});
