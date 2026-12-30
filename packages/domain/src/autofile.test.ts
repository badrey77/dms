import { describe, expect, it } from 'vitest';
import {
  extractField,
  indexPage,
  parseAmount,
  parseDate,
  phraseAt,
  safeRegex,
  scoreTemplate,
  typeRawValue,
  wordsInBox,
  type PageWords,
  type Word,
} from './autofile.js';

/** Lay out text lines as words: line i at y = 0.1 + i*0.05, words 0.08 wide with 0.02 gaps; rtl lines run from the right. */
function page(lines: string[], opts: { rtl?: boolean; conf?: number; pageNo?: number } = {}): PageWords {
  const words: Word[] = [];
  const texts: string[] = [];
  lines.forEach((line, i) => {
    const ws = line.split(' ');
    texts.push(ws.join(' '));
    ws.forEach((t, j) => {
      const x = opts.rtl ? 0.9 - (j + 1) * 0.1 : 0.05 + j * 0.1;
      words.push({ t, x, y: 0.1 + i * 0.05, w: 0.08, h: 0.03, c: opts.conf ?? 0.95, d: opts.rtl ? 'rtl' : 'ltr' });
    });
  });
  return { pageNo: opts.pageNo ?? 1, text: texts.join('\n'), words, dir: opts.rtl ? 'rtl' : 'ltr' };
}

const ev = (p: PageWords[], manifest: Record<string, unknown> = {}, barcodes: string[] = []) => ({
  pages: p.map(indexPage),
  manifest,
  barcodes,
});

describe('scoreTemplate', () => {
  const rules = {
    threshold: 0.8,
    keywords: [
      { pattern: 'invoice', weight: 2 },
      { pattern: 'total due', weight: 1 },
      { pattern: 'VAT\\s*\\d+%', kind: 'regex' as const, weight: 1 },
    ],
  };
  const pages = [indexPage(page(['ACME SA Invoice', 'Total due 1 200,00 EUR', 'VAT 20% included']))];
  it('combines keyword weight against 60% of the total', () => {
    const s = scoreTemplate(rules, { pages, folderId: null, origin: null, barcodes: [] });
    expect(s.confidence).toBe(1);
    expect(s.matches.map((m) => m.kind)).toEqual(['keyword', 'keyword', 'regex']);
  });
  it('a partial match stays below the threshold', () => {
    const p = [indexPage(page(['Total due']))];
    const s = scoreTemplate({ ...rules, keywords: [...rules.keywords] }, { pages: p, folderId: null, origin: null, barcodes: [] });
    expect(s.confidence).toBeCloseTo(1 / 2.4, 3);
    expect(s.confidence).toBeLessThan(s.threshold);
  });
  it('source mapping and barcode combine as noisy-or', () => {
    const r = { sources: [{ folderId: 'f1', confidence: 0.6 }], barcodes: [{ pattern: '^INV-', confidence: 0.5 }] };
    const s = scoreTemplate(r, { pages: [], folderId: 'f1', origin: 'upload', barcodes: ['INV-77'] });
    expect(s.confidence).toBeCloseTo(0.8, 5);
    expect(scoreTemplate(r, { pages: [], folderId: 'other', origin: null, barcodes: [] }).matches).toEqual([]);
  });
  it('matches Arabic keywords across alef and diacritic variants and Arabic-Indic digits', () => {
    const p = [indexPage(page(['فاتورة رقم ١٢٣'], { rtl: true }))];
    const s = scoreTemplate({ keywords: [{ pattern: 'فَاتورَة' }, { pattern: 'رقم 123' }] }, { pages: p, folderId: null, origin: null, barcodes: [] });
    expect(s.matches).toHaveLength(2);
    expect(s.confidence).toBe(1);
  });
  it('respects the pages filter and ignores unsafe regexes', () => {
    const p = [indexPage(page(['Invoice'], { pageNo: 2 }))];
    expect(scoreTemplate({ keywords: [{ pattern: 'invoice', pages: [1] }] }, { pages: p, folderId: null, origin: null, barcodes: [] }).confidence).toBe(0);
    expect(safeRegex('(a+)+b')).toBeNull();
    expect(scoreTemplate({ keywords: [{ pattern: '(a+)+', kind: 'regex' }] }, { pages: p, folderId: null, origin: null, barcodes: [] }).matches).toEqual([]);
  });
});

describe('parseAmount / parseDate', () => {
  it.each([
    ['1 234,56', 1234.56],
    ['1.234,56', 1234.56],
    ['1,234.56', 1234.56],
    ['1234.5', 1234.5],
    ['1,234', 1234],
    ['12,50 EUR', 12.5],
    ['-45,00', -45],
    ['١٬٢٣٤٫٥٦', 1234.56],
    ['١٢٣٤٥', 12345],
    ['abc', null],
  ])('amount %s', (raw, n) => expect(parseAmount(raw)).toBe(n));

  it.each([
    ['2026-03-05', 'dmy', '2026-03-05'],
    ['05/03/2026', 'dmy', '2026-03-05'],
    ['05/03/2026', 'mdy', '2026-05-03'],
    ['5.3.26', 'dmy', '2026-03-05'],
    ['12 mars 2026', 'dmy', '2026-03-12'],
    ['March 12, 2026', 'dmy', '2026-03-12'],
    ['٠٥/٠٣/٢٠٢٦', 'dmy', '2026-03-05'],
    ['31/02/2026', 'dmy', null],
  ] as const)('date %s', (raw, order, iso) => expect(parseDate(raw, order)).toBe(iso));
});

describe('typeRawValue', () => {
  it('types dates, money, enums and booleans', () => {
    expect(typeRawValue({ key: 'd', label: 'Date', type: 'date' }, '05/03/2026')).toEqual({ ok: true, value: '2026-03-05' });
    expect(typeRawValue({ key: 'a', label: 'Amount', type: 'money', validation: { currency: 'EUR' } }, '1 234,50 EUR')).toEqual({ ok: true, value: { amount: 1234.5, currency: 'EUR' } });
    expect(typeRawValue({ key: 'a', label: 'Amount', type: 'money' }, '12,00')).toMatchObject({ ok: false, code: 'currency' });
    expect(typeRawValue({ key: 'a', label: 'Amount', type: 'money' }, '12,00 €')).toEqual({ ok: true, value: { amount: 12, currency: 'EUR' } });
    expect(typeRawValue({ key: 'e', label: 'Kind', type: 'enum', validation: { options: [{ value: 'a', label: 'Alpha' }] } }, 'alpha')).toEqual({ ok: true, value: 'a' });
    expect(typeRawValue({ key: 'b', label: 'Paid', type: 'boolean' }, 'Oui')).toEqual({ ok: true, value: true });
    expect(typeRawValue({ key: 'n', label: 'N', type: 'number' }, 'x')).toMatchObject({ ok: false });
  });
});

describe('extractField', () => {
  const inv = page(['Invoice No: INV-2026-0042', 'Vendor Acme SA', 'Date 05/03/2026', 'Total 1 250,00 EUR'], { conf: 0.9 });

  it('reads the words right of an anchor label with confidence and bbox', () => {
    const r = extractField({ anchor: { text: 'Vendor' } }, ev([inv]))!;
    expect(r.raw).toBe('Acme SA');
    expect(r.confidence).toBeCloseTo(0.9, 4);
    expect(r.bbox).toMatchObject({ page: 1 });
    expect(r.bbox!.x).toBeCloseTo(0.15, 3);
  });
  it('applies a regex group inside the anchor text', () => {
    expect(extractField({ anchor: { text: 'Invoice No', position: 'right' }, regex: { pattern: '(INV-\\d{4}-\\d+)' } }, ev([inv]))!.raw).toBe('INV-2026-0042');
  });
  it('reads below an anchor and honours the rule confidence', () => {
    const p = page(['Vendor', 'Acme SA']);
    const r = extractField({ anchor: { text: 'vendor', position: 'below' }, confidence: 0.5 }, ev([p]))!;
    expect(r.raw).toBe('Acme SA');
    expect(r.confidence).toBeCloseTo(0.475, 4);
  });
  it('reads an absolute zone and a page regex', () => {
    const z = extractField({ zone: { x: 0.04, y: 0.19, w: 0.9, h: 0.04 } }, ev([inv]))!;
    expect(z.raw).toBe('Date 05/03/2026');
    expect(wordsInBox(indexPage(inv), { x: 0, y: 0.09, w: 1, h: 0.04 }).map((w) => w.t)).toEqual(['Invoice', 'No:', 'INV-2026-0042']);
    const r = extractField({ regex: { pattern: 'Total\\s+([\\d ,.]+\\d)' } }, ev([inv]))!;
    expect(r.raw).toBe('1 250,00');
    expect(r.bbox).not.toBeNull();
  });
  it('manifest wins, then barcode, and a miss is null', () => {
    expect(extractField({ manifestKey: 'vendor', anchor: { text: 'Vendor' } }, ev([inv], { vendor: 'From manifest' }))).toMatchObject({ raw: 'From manifest', confidence: 1, source: 'manifest', bbox: null });
    expect(extractField({ barcode: { pattern: '^INV-(\\d+)', group: 1 } }, ev([], {}, ['INV-77']))!.raw).toBe('77');
    expect(extractField({ anchor: { text: 'Nothing' } }, ev([inv]))).toBeNull();
  });
  it('stops at a wide gap between columns', () => {
    const p: PageWords = { pageNo: 1, text: 'Vendor Acme Date', words: [
      { t: 'Vendor', x: 0.05, y: 0.1, w: 0.08, h: 0.03, c: 1 },
      { t: 'Acme', x: 0.15, y: 0.1, w: 0.08, h: 0.03, c: 1 },
      { t: 'Date', x: 0.8, y: 0.1, w: 0.08, h: 0.03, c: 1 },
    ] };
    expect(extractField({ anchor: { text: 'Vendor' } }, ev([p]))!.raw).toBe('Acme');
  });

  it('works on an Arabic invoice: label on the right, value to its left, Arabic-Indic digits', () => {
    const ar = page(['رقم الفاتورة ١٢٣٤٥', 'المورد شركة النور', 'المجموع ١٬٢٥٠٫٠٠ درهم'], { rtl: true });
    const num = extractField({ anchor: { text: 'رقم الفاتورة' } }, ev([ar]))!;
    expect(num.raw).toBe('١٢٣٤٥');
    expect(typeRawValue({ key: 'n', label: 'No', type: 'number' }, num.raw)).toEqual({ ok: true, value: 12345 });
    const vendor = extractField({ anchor: { text: 'المورد', position: 'right' } }, ev([ar]))!;
    expect(vendor.raw).toBe('شركة النور');
    const total = extractField({ anchor: { text: 'المجموع' } }, ev([ar]))!;
    expect(typeRawValue({ key: 't', label: 'Total', type: 'money' }, total.raw)).toEqual({ ok: true, value: { amount: 1250, currency: 'MAD' } });
    const viaRegex = extractField({ regex: { pattern: 'المجموع\\s+([\\d.,٫٬]+)' } }, ev([ar]))!;
    expect(parseAmount(viaRegex.raw)).toBe(1250);
  });
});

describe('edge cases', () => {
  const inv = page(['Invoice No: INV-1', 'Vendor Acme SA', 'Date 05/03/2026'], { conf: 0.8 });
  it('anchors by regex and page, below on rtl pages, and misses cleanly', () => {
    expect(extractField({ anchor: { text: 'Vend.r', regex: true, page: 1, position: 'right' } }, ev([inv]))!.raw).toBe('Acme SA');
    expect(extractField({ anchor: { text: 'Vendor', page: 2 } }, ev([inv]))).toBeNull();
    expect(extractField({ anchor: { text: '(a+)+', regex: true } }, ev([inv]))).toBeNull();
    expect(extractField({ anchor: { text: 'zzz', regex: true } }, ev([inv]))).toBeNull();
    expect(extractField({ anchor: { text: '   ' } }, ev([inv]))).toBeNull();
    const ar = page(['المورد', 'شركة النور'], { rtl: true });
    expect(extractField({ anchor: { text: 'المورد', position: 'below' } }, ev([ar]))!.raw).toContain('\u0634\u0631\u0643\u0629');
    const below = page(['Vendor', 'Acme']);
    expect(extractField({ anchor: { text: 'Vendor', position: 'right' } }, ev([below]))).toBeNull();
    expect(extractField({ anchor: { text: 'Acme', position: 'below' } }, ev([below]))).toBeNull();
  });
  it('zone and regex page filters, bad patterns and empty groups', () => {
    expect(extractField({ zone: { page: 3, x: 0, y: 0, w: 1, h: 1 } }, ev([inv]))).toBeNull();
    expect(extractField({ zone: { x: 0, y: 0.5, w: 1, h: 0.1 } }, ev([inv]))).toBeNull();
    expect(extractField({ regex: { pattern: '(a+)+' } }, ev([inv]))).toBeNull();
    expect(extractField({ regex: { pattern: 'Vendor (Acme)', page: 2 } }, ev([inv]))).toBeNull();
    expect(extractField({ regex: { pattern: 'Vendor\\s+Acme', group: 0 } }, ev([inv]))!.raw).toBe('Vendor Acme');
    expect(extractField({ zone: { x: 0, y: 0.09, w: 1, h: 0.04 }, regex: { pattern: 'nomatch' } }, ev([inv]))).toBeNull();
    expect(extractField({ barcode: {} }, ev([], {}, ['X1']))!.raw).toBe('X1');
    expect(extractField({ barcode: { pattern: '(' } }, ev([], {}, ['X1']))).toBeNull();
    expect(extractField({ barcode: { pattern: '^Z' } }, ev([], {}, ['X1']))).toBeNull();
    expect(extractField({ manifestKey: 'k' }, ev([], { k: '  ' }))).toBeNull();
  });
  it('sources by origin, both keys, unmatched barcode and rules without a target', () => {
    const e = { pages: [], folderId: 'f', origin: 'email', barcodes: [] };
    expect(scoreTemplate({ sources: [{ origin: 'email', confidence: 0.7 }] }, e).confidence).toBe(0.7);
    expect(scoreTemplate({ sources: [{ origin: 'email', folderId: 'x' }] }, e).confidence).toBe(0);
    expect(scoreTemplate({ barcodes: [{ pattern: '^Q' }, { pattern: '(' }] }, e).confidence).toBe(0);
    expect(scoreTemplate({}, e)).toEqual({ confidence: 0, threshold: 0.8, matches: [] });
    expect(scoreTemplate({ keywords: [{ pattern: '  ' }] }, e).confidence).toBe(0);
  });
  it('parses and types odd values', () => {
    expect(parseAmount("1'234.50")).toBe(1234.5);
    expect(parseAmount('1.234.567')).toBe(1234567);
    expect(parseAmount('+')).toBeNull();
    expect(parseDate('Mar 5 2026')).toBe('2026-03-05');
    expect(parseDate('5th foo 2026')).toBeNull();
    expect(parseDate('foo 5 2026')).toBeNull();
    expect(parseDate('nothing')).toBeNull();
    expect(safeRegex('(')).toBeNull();
    expect(safeRegex('x'.repeat(201))).toBeNull();
    expect(typeRawValue({ key: 'd', label: 'D', type: 'datetime' }, '5/3/2026')).toEqual({ ok: true, value: '2026-03-05T00:00:00.000Z' });
    expect(typeRawValue({ key: 'd', label: 'D', type: 'date' }, 'nope')).toMatchObject({ ok: false });
    expect(typeRawValue({ key: 'm', label: 'M', type: 'money' }, 'abc')).toMatchObject({ ok: false });
    expect(typeRawValue({ key: 'b', label: 'B', type: 'boolean' }, 'no')).toEqual({ ok: true, value: false });
    expect(typeRawValue({ key: 'b', label: 'B', type: 'boolean' }, '?')).toMatchObject({ ok: false });
    expect(typeRawValue({ key: 'e', label: 'E', type: 'enum' }, 'z')).toMatchObject({ ok: false, code: 'option' });
    expect(typeRawValue({ key: 't', label: 'T', type: 'text' }, '  hi ')).toEqual({ ok: true, value: 'hi' });
    expect(typeRawValue({ key: 'm', label: 'M', type: 'money' }, '10 USD', { currency: 'GBP' })).toEqual({ ok: true, value: { amount: 10, currency: 'GBP' } });
  });
});

describe('phraseAt (click-to-capture on a point)', () => {
  const p = indexPage(page(['Vendor: Acme SA', 'Total: 3 400,00', 'Ref 12']));
  const text = (ws: Word[]) => ws.map((w) => w.t).join(' ');
  it('takes the words next to the one clicked, without the label', () => {
    expect(text(phraseAt(p, { x: 0.18, y: 0.11 }))).toBe('Acme SA');
    expect(text(phraseAt(p, { x: 0.28, y: 0.11 }))).toBe('Acme SA');
    expect(text(phraseAt(p, { x: 0.28, y: 0.16 }))).toBe('3 400,00');
  });
  it('a click on a label takes the label only; nothing there is empty; a wide gap ends the phrase', () => {
    expect(text(phraseAt(p, { x: 0.08, y: 0.11 }))).toBe('Vendor:');
    expect(phraseAt(p, { x: 0.9, y: 0.9 })).toEqual([]);
    const far = indexPage({ pageNo: 1, text: 'Ref 12', words: [{ t: 'Ref', x: 0.05, y: 0.1, w: 0.06, h: 0.03, c: 1 }, { t: '12', x: 0.5, y: 0.1, w: 0.04, h: 0.03, c: 1 }] });
    expect(text(phraseAt(far, { x: 0.07, y: 0.11 }))).toBe('Ref');
  });
  it('leaves out the anchor words of the field when the label has no colon', () => {
    const q = indexPage(page(['Vendor Acme SA']));
    expect(text(phraseAt(q, { x: 0.18, y: 0.11 }))).toBe('Vendor Acme SA');
    expect(text(phraseAt(q, { x: 0.18, y: 0.11 }, ['vendor']))).toBe('Acme SA');
  });
  it('keeps the reading order on right-to-left lines', () => {
    const r = indexPage(page(['المورد: شركة أكمي'], { rtl: true }));
    expect(text(phraseAt(r, { x: 0.74, y: 0.11 }))).toBe('شركة أكمي');
  });
});

describe('right-to-left text layers (born-digital: words carry no direction)', () => {
  /** A text layer page: words listed in logical order with their left edge; no `d`, and no `dir` unless given. */
  const layer = (rows: [string, number][][], dir?: 'rtl' | 'ltr'): PageWords => ({
    pageNo: 1,
    text: rows.map((r) => r.map(([t]) => t).join(' ')).join('\n'),
    words: rows.flatMap((r, i) => r.map(([t, x]) => ({ t, x, y: 0.1 + i * 0.05, w: 0.08, h: 0.03, c: 1 }))),
    ...(dir ? { dir } : {}),
  });
  const read = (p: PageWords, text: string, position?: 'right' | 'below' | 'rightOrBelow' | 'leftOf' | 'rightOf') =>
    extractField({ anchor: { text, ...(position ? { position } : {}) } }, ev([p]))?.raw ?? null;

  it.each([undefined, 'rtl', 'ltr'] as const)('reads the value left of a multi-word Arabic label (page dir %s)', (dir) => {
    const p = layer([[['رقم', 0.85], ['الفاتورة:', 0.75], ['INV-2024-0042', 0.6]]], dir);
    for (const label of ['رقم الفاتورة:', 'رقم الفاتورة', ': رقم الفاتورة :']) {
      expect(read(p, label)).toBe('INV-2024-0042');
      expect(read(p, label, 'right')).toBe('INV-2024-0042');
    }
  });
  it('ignores a colon printed first or on its own', () => {
    expect(read(layer([[['رقم', 0.85], [':الفاتورة', 0.75], ['77', 0.6]]]), 'رقم الفاتورة:')).toBe('77');
    expect(read(layer([[['المورد', 0.85], [':', 0.82], ['النور', 0.7]]]), 'المورد')).toBe('النور');
    expect(read(layer([[['Vendor', 0.05], [':', 0.15], ['Acme', 0.2]]]), 'Vendor:')).toBe('Acme');
  });
  it('keeps the order of a Latin value on an Arabic line, however long', () => {
    const p = layer([[['اسم', 0.85], ['المورد:', 0.75], ['Acme', 0.45], ['Trading', 0.55], ['Company', 0.65]]]);
    expect(read(p, 'اسم المورد')).toBe('Acme Trading Company');
    expect(wordsInBox(indexPage(layer([[['المورد', 0.8], ['شركة', 0.7], ['Acme', 0.5], ['SA', 0.6]]], 'rtl')), { x: 0, y: 0, w: 1, h: 1 }).map((w) => w.t)).toEqual(['المورد', 'شركة', 'Acme', 'SA']);
  });
  it('reads below an Arabic label, towards the left', () => {
    const p = layer([[['المورد', 0.8]], [['شركة', 0.8], ['النور', 0.7], ['للتجارة', 0.6]]]);
    expect(read(p, 'المورد', 'below')).toBe('شركة النور للتجارة');
    expect(read(p, 'المورد')).toBe('شركة النور للتجارة');
  });
  it('leftOf and rightOf are physical sides whatever the direction', () => {
    const ar = layer([[['A1', 0.8], ['الرمز', 0.65], ['B2', 0.5]]], 'rtl');
    expect([read(ar, 'الرمز', 'leftOf'), read(ar, 'الرمز', 'rightOf'), read(ar, 'الرمز', 'right')]).toEqual(['B2', 'A1', 'B2']);
    const fr = layer([[['Jean', 0.05], ['Dupont', 0.15], ['Nom', 0.3], ['X9', 0.45]]]);
    expect([read(fr, 'Nom', 'leftOf'), read(fr, 'Nom', 'rightOf'), read(fr, 'Nom', 'right')]).toEqual(['Jean Dupont', 'X9', 'X9']);
    expect(read(layer([[['Nom', 0.3]], [['X9', 0.3]]]), 'Nom', 'leftOf')).toBeNull();
  });
  it('works on a mixed page: Arabic and French labels each read their own way', () => {
    const p = layer([
      [['Facture', 0.05], ['N°:', 0.15], ['F-12', 0.25]],
      [['المجموع:', 0.8], ['1250,00', 0.65], ['درهم', 0.55]],
    ]);
    expect(read(p, 'Facture N°')).toBe('F-12');
    expect(read(p, 'المجموع')).toBe('1250,00 درهم');
  });
  it('takes a phrase in reading order without OCR directions', () => {
    const p = indexPage(layer([[['المورد:', 0.8], ['شركة', 0.71], ['النور', 0.62]]]));
    expect(phraseAt(p, { x: 0.64, y: 0.11 }).map((w) => w.t)).toEqual(['شركة', 'النور']);
  });
  const score = (text: string[], pattern: string) => {
    const pages = [indexPage(layer([text.map((t, i): [string, number] => [t, 0.8 - i * 0.1])]))];
    return scoreTemplate({ keywords: [{ pattern }] }, { pages, folderId: null, origin: null, barcodes: [] }).confidence;
  };
  it.each(['فاتورة', 'الفاتورة', 'والفاتورة', 'بالفاتورة', 'للفاتورة', 'وللفاتورة', 'فبالفاتورة', 'كفاتورة', 'وفاتورة', 'لفاتورة'])(
    'a keyword without the article matches %s',
    (word) => expect(score([word], 'فاتورة')).toBe(1),
  );
  it('a keyword with the article needs it, attached particles allowed', () => {
    for (const word of ['الفاتورة', 'والفاتورة', 'بالفاتورة', 'للفاتورة', 'وللفاتورة']) expect(score([word], 'الفاتورة')).toBe(1);
    for (const word of ['فاتورة', 'بفاتورة', 'لفاتورة']) expect(score([word], 'الفاتورة')).toBe(0);
  });
  it('still matches whole words only', () => {
    for (const word of ['فاتورتان', 'الفاتورةx', 'مفاتورة']) expect(score([word], 'فاتورة')).toBe(0);
    expect(score(['ورقم', 'الفاتورة:'], 'رقم الفاتورة')).toBe(1);
    expect(score(['xinvoice'], 'invoice')).toBe(0);
  });
  it('matches labels and keywords against stored presentation forms', () => {
    // "فاتورة" and the ligature "لا" as a legacy text layer may hold them.
    const legacy = '\uFED3\uFE8E\uFE97\uFEEE\uFEAD\uFE93';
    expect(score([legacy], 'فاتورة')).toBe(1);
    expect(score(['\uFEFB'], 'لا')).toBe(1);
    expect(extractField({ anchor: { text: 'فاتورة' } }, ev([layer([[[legacy, 0.8], ['77', 0.6]]])]))?.raw).toBe('77');
  });
});
