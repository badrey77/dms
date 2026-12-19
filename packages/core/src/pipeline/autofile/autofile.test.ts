import { describe, expect, it } from 'vitest';
import { assertAutofileConfig } from '../../metadata/autofile-config.js';
import { AutoFileService, type FieldBundle, type TemplateBundle } from './autofile.service.js';
import { indexPage } from '@dms/domain/autofile';

const auto = new AutoFileService({} as never, {} as never);

const field = (o: Partial<FieldBundle> & Pick<FieldBundle, 'key' | 'type'>): FieldBundle =>
  ({ id: o.key, templateId: 't', label: o.key, required: false, multi: false, retired: false, validation: {}, defaultValue: null, help: null, searchable: true, position: 0, extractionHints: null, hints: null, ...o }) as FieldBundle;

const bundle: TemplateBundle = {
  id: 't',
  key: 'invoice',
  name: 'Invoice',
  status: 'active',
  rules: null,
  hints: { minConfidence: 0.8, duplicateKey: [] },
  fields: [
    field({ key: 'vendor', type: 'text', required: true }),
    field({ key: 'date', type: 'date' }),
    field({ key: 'total', type: 'money', validation: { currency: 'MAD' } }),
  ],
};
const meta = { confidence: 0.9, source: 'extraction' as const, bbox: null };

describe('assertAutofileConfig (T9.01)', () => {
  it('accepts the documented shapes and nothing', () => {
    expect(() => assertAutofileConfig({})).not.toThrow();
    expect(() =>
      assertAutofileConfig({
        classificationRules: { keywords: [{ pattern: 'invoice' }, { pattern: 'VAT\\s*\\d+', kind: 'regex' }], barcodes: [{ pattern: '^INV' }], sources: [{ origin: 'email' }] },
        extractionHints: { minConfidence: 0.7, duplicateKey: ['vendor'] },
        fieldHints: [{ path: 'f', hints: { anchor: { text: 'Vendor' } } }, { path: 'g', hints: null }],
      }),
    ).not.toThrow();
  });
  it('reports every problem with its path', () => {
    try {
      assertAutofileConfig({
        classificationRules: { keywords: [{ pattern: '(a+)+', kind: 'regex' }], barcodes: [{ pattern: '(' }] },
        extractionHints: { minConfidence: 3 },
        fieldHints: [{ path: 'fields.0.extractionHints', hints: {} }, { path: 'fields.1.extractionHints', hints: { barcode: { pattern: '(' }, anchor: { text: '(', regex: true } } }],
      });
      expect.unreachable();
    } catch (e) {
      const paths = ((e as { extra: { errors: { path: string }[] } }).extra.errors).map((x) => x.path);
      expect(paths).toEqual([
        'classificationRules.keywords.0.pattern',
        'classificationRules.barcodes.0.pattern',
        'extractionHints.minConfidence',
        'fields.0.extractionHints',
        'fields.1.extractionHints.barcode.pattern',
        'fields.1.extractionHints.anchor.text',
      ]);
    }
  });
});

describe('AutoFileService', () => {
  it('types raw text per field and keeps the reason when it does not fit', () => {
    expect(auto.typed(bundle.fields[1]!, '05/03/2026', meta)).toMatchObject({ value: '2026-03-05', error: null });
    expect(auto.typed(bundle.fields[1]!, 'soon', meta)).toMatchObject({ value: null, error: { code: 'type' } });
    expect(auto.typed(bundle.fields[2]!, '1 234,50', meta)).toMatchObject({ value: { amount: 1234.5, currency: 'MAD' } });
    expect(auto.typed(field({ key: 'm', type: 'text', multi: true }), 'a', meta).error).toMatchObject({ code: 'type' });
    expect(auto.typed(field({ key: 'n', type: 'number', validation: { max: 10 } as never }), '99', meta).error).toMatchObject({ code: 'max' });
  });

  it('reviewer values: text is typed, other values are checked, empty clears', () => {
    expect(auto.fromReviewer(bundle.fields[0]!, 'Acme SA', null)).toMatchObject({ value: 'Acme SA', source: 'review', confidence: 1 });
    expect(auto.fromReviewer(bundle.fields[0]!, '  ', null)).toMatchObject({ value: null, raw: null });
    expect(auto.fromReviewer(bundle.fields[2]!, { amount: 5, currency: 'MAD' }, null).value).toEqual({ amount: 5, currency: 'MAD' });
    expect(auto.fromReviewer(bundle.fields[2]!, { amount: 'x' }, null).error).not.toBeNull();
  });

  it('review reasons: required, invalid, low confidence; a confirmed set only fails on required and invalid', () => {
    const v = {
      date: auto.typed(bundle.fields[1]!, 'soon', meta),
      total: auto.typed(bundle.fields[2]!, '10,00', { ...meta, confidence: 0.5 }),
    };
    expect(auto.reasons(bundle, v, { confirmed: false })).toEqual([
      { code: 'REQUIRED_MISSING', field: 'vendor', message: 'vendor is required' },
      { code: 'INVALID_VALUE', field: 'date', message: expect.any(String), confidence: 0.9 },
      { code: 'LOW_CONFIDENCE', field: 'total', confidence: 0.5, threshold: 0.8 },
    ]);
    expect(auto.reasons(bundle, v, { confirmed: true }).map((r) => r.code)).toEqual(['REQUIRED_MISSING', 'INVALID_VALUE']);
    expect(auto.reasons({ ...bundle, hints: { minConfidence: 0.4, duplicateKey: [] } }, { vendor: auto.typed(bundle.fields[0]!, 'A', meta), total: v.total }, { confirmed: false })).toEqual([]);
  });

  it('classifies by evidence and orders candidates; templates without evidence are left out', () => {
    const page = indexPage({ pageNo: 1, text: 'INVOICE total', words: [{ t: 'INVOICE', x: 0, y: 0, w: 0.1, h: 0.03, c: 1 }, { t: 'total', x: 0.2, y: 0, w: 0.1, h: 0.03, c: 1 }] });
    const mk = (key: string, kw: string): TemplateBundle => ({ ...bundle, id: key, key, name: key, rules: { threshold: 0.8, keywords: [{ pattern: kw, kind: 'keyword', weight: 1 }], sources: [], barcodes: [] } });
    const out = auto.classify([mk('b', 'nothing'), mk('a', 'invoice')], { pages: [page], folderId: null, origin: null, barcodes: [] });
    expect(out.map((c) => c.key)).toEqual(['a']);
    expect(out[0]).toMatchObject({ confidence: 1, threshold: 0.8 });
  });

  it('click-to-capture takes the word under a point or the words in a box, typed for the field', () => {
    const page = indexPage({
      pageNo: 1,
      text: 'Date 05/03/2026',
      words: [{ t: 'Date', x: 0.1, y: 0.1, w: 0.08, h: 0.03, c: 1 }, { t: '05/03/2026', x: 0.2, y: 0.1, w: 0.2, h: 0.03, c: 0.8 }],
    });
    expect(auto.capture(bundle.fields[1]!, page, { x: 0.3, y: 0.11 })).toMatchObject({ raw: '05/03/2026', value: '2026-03-05', confidence: 0.8, source: 'review' });
    expect(auto.capture(bundle.fields[0]!, page, { x: 0.05, y: 0.09, w: 0.5, h: 0.06 })?.raw).toBe('Date 05/03/2026');
    expect(auto.capture(bundle.fields[0]!, page, { x: 0.9, y: 0.9 })).toBeNull();
  });
});
