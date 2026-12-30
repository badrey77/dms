import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SEARCH_QUERY_LIMITS, foldSearchText, remapHighlight, formatSearchQuery, parseSearchQuery, positiveLeaves, searchLeaves, type SearchNode } from './search-query.js';

const ok = (q: string): SearchNode | null => {
  const r = parseSearchQuery(q);
  if (!r.ok) throw new Error(`${q}: ${r.error.message} @${r.error.offset}`);
  return r.ast;
};
const err = (q: string) => {
  const r = parseSearchQuery(q);
  if (r.ok) throw new Error(`${q} parsed`);
  return r.error;
};
const term = (value: string, field: string | null = null, extra: object = {}): SearchNode => ({ type: 'term', field, value, ...extra });

describe('parseSearchQuery (T5.03)', () => {
  it('empty and blank queries match everything', () => {
    expect(ok('')).toBeNull();
    expect(ok('   ')).toBeNull();
  });

  it('words are ANDed by juxtaposition', () => {
    expect(ok('acme')).toEqual(term('acme'));
    expect(ok('acme invoice')).toEqual({ type: 'and', children: [term('acme'), term('invoice')] });
    expect(ok('acme AND invoice')).toEqual(ok('acme invoice'));
  });

  it('phrases, with escapes', () => {
    expect(ok('"Acme SA"')).toEqual({ type: 'phrase', field: null, value: 'Acme SA' });
    expect(ok('"say \\"hi\\" \\\\ there"')).toEqual({ type: 'phrase', field: null, value: 'say "hi" \\ there' });
  });

  it('field:value, field names lowercased, values kept', () => {
    expect(ok('vendor:"Acme SA"')).toEqual({ type: 'phrase', field: 'vendor', value: 'Acme SA' });
    expect(ok('Tag:Paid')).toEqual(term('Paid', 'tag'));
    expect(ok('name:INV-4471')).toEqual(term('INV-4471', 'name'));
  });

  it('demo step 2: vendor and amount range', () => {
    expect(ok('vendor:"Acme SA" amount:[1000 TO 5000]')).toEqual({
      type: 'and',
      children: [
        { type: 'phrase', field: 'vendor', value: 'Acme SA' },
        { type: 'range', field: 'amount', from: '1000', to: '5000', fromInclusive: true, toInclusive: true },
      ],
    });
  });

  it('exclusive and open ranges, comparisons with and without a colon', () => {
    expect(ok('date:{2026-01-01 TO *]')).toEqual({ type: 'range', field: 'date', from: '2026-01-01', to: null, fromInclusive: false, toInclusive: false });
    expect(ok('amount:>=1000')).toEqual({ type: 'range', field: 'amount', from: '1000', to: null, fromInclusive: true, toInclusive: false });
    expect(ok('amount:<5')).toEqual({ type: 'range', field: 'amount', from: null, to: '5', fromInclusive: false, toInclusive: false });
    expect(ok('amount>1000')).toEqual({ type: 'range', field: 'amount', from: '1000', to: null, fromInclusive: false, toInclusive: false });
    expect(ok('Modified<=2026-12-31')).toEqual({ type: 'range', field: 'modified', from: null, to: '2026-12-31', fromInclusive: false, toInclusive: true });
    expect(ok('vendor:["A b" TO "C"}')).toEqual({ type: 'range', field: 'vendor', from: 'A b', to: 'C', fromInclusive: true, toInclusive: false });
  });

  it('demo step 3: fuzzy, and prefix', () => {
    expect(ok('acmee~')).toEqual(term('acmee', null, { fuzzy: true }));
    expect(ok('name:acm*')).toEqual(term('acm', 'name', { prefix: true }));
  });

  it('OR binds looser than AND; NOT and - negate; parentheses group', () => {
    expect(ok('a b OR c')).toEqual({ type: 'or', children: [{ type: 'and', children: [term('a'), term('b')] }, term('c')] });
    expect(ok('a (b OR c)')).toEqual({ type: 'and', children: [term('a'), { type: 'or', children: [term('b'), term('c')] }] });
    expect(ok('-draft')).toEqual({ type: 'not', child: term('draft') });
    expect(ok('acme NOT tag:paid')).toEqual({ type: 'and', children: [term('acme'), { type: 'not', child: term('paid', 'tag') }] });
    expect(ok('NOT NOT x')).toEqual({ type: 'not', child: { type: 'not', child: term('x') } });
  });

  it('lowercase and/or/not are words; a dash inside a word is not a negation', () => {
    expect(ok('rock and roll')).toEqual({ type: 'and', children: [term('rock'), term('and'), term('roll')] });
    expect(ok('INV-4471 e-mail')).toEqual({ type: 'and', children: [term('INV-4471'), term('e-mail')] });
    expect(ok('a - b')).toEqual({ type: 'and', children: [term('a'), term('-'), term('b')] });
  });

  it('reports errors with offsets', () => {
    expect(err('"open')).toMatchObject({ offset: 0, message: expect.stringMatching(/phrase/) });
    expect(err('(a b')).toMatchObject({ offset: 0, message: 'Missing ")"' });
    expect(err('a b)')).toMatchObject({ offset: 3 });
    expect(err('()').message).toMatch(/Empty/);
    expect(err('amount:[1 2]').message).toMatch(/TO/);
    expect(err('amount:[1 TO 2').message).toMatch(/close/);
    expect(err('amount:[* TO *]').message).toMatch(/bound/);
    expect(err('[1 TO 2]').message).toMatch(/field/);
    expect(err('vendor:').message).toMatch(/value/);
    expect(err('a OR').message).toMatch(/OR/);
    expect(err('OR a').message).toMatch(/OR/);
    expect(err('a AND').message).toMatch(/AND/);
    expect(err('NOT').message).toMatch(/NOT/);
    expect(err('1x:y').message).toMatch(/field/);
    expect(err('amount:>').message).toMatch(/value/);
    expect(err('x:]').message).toBeTruthy();
    expect(err('a ~').message).toBeTruthy();
  });

  it('enforces the limits', () => {
    expect(err('x'.repeat(SEARCH_QUERY_LIMITS.maxLength + 1)).message).toMatch(/longer/);
    expect(err(Array.from({ length: SEARCH_QUERY_LIMITS.maxTerms + 1 }, (_, i) => `t${i}`).join(' ')).message).toMatch(/terms/);
    expect(err(`${'('.repeat(11)}a${')'.repeat(11)}`).message).toMatch(/nested/);
    expect(ok(`${'('.repeat(10)}a${')'.repeat(10)}`)).toEqual(term('a'));
  });

  it('leaves and positive leaves', () => {
    const ast = ok('acme -paid vendor:"X" (a OR b)');
    expect(searchLeaves(ast).map((l) => ('value' in l ? l.value : l.field))).toEqual(['acme', 'paid', 'X', 'a', 'b']);
    expect(positiveLeaves(ast).map((l) => ('value' in l ? l.value : ''))).toEqual(['acme', 'X', 'a', 'b']);
    expect(searchLeaves(null)).toEqual([]);
    expect(positiveLeaves(ok('amount:[1 TO 2]'))).toHaveLength(1);
  });
});

describe('formatSearchQuery', () => {
  it.each([
    'acme',
    'vendor:"Acme SA" amount:[1000 TO 5000]',
    'a b OR c',
    'a (b OR c)',
    '(a OR b) c',
    'NOT tag:paid',
    'acmee~ name:acm*',
    'date:{2026-01-01 TO *]',
    'amount:>=10 amount:<20',
    'NOT (a OR b)',
  ])('round-trips %s', (q) => {
    const ast = ok(q);
    expect(ok(formatSearchQuery(ast))).toEqual(ast);
  });

  it('formats null as empty and quotes what needs it', () => {
    expect(formatSearchQuery(null)).toBe('');
    expect(formatSearchQuery(term('a b', 'vendor'))).toBe('vendor:"a b"');
    expect(formatSearchQuery(term('OR'))).toBe('"OR"');
  });

  it('round-trips arbitrary ASTs (property)', () => {
    const value = fc.string({ minLength: 1, maxLength: 8 }).filter((s) => s.trim() === s && s.length > 0);
    const field = fc.constantFrom(null, 'name', 'vendor', 'amount');
    const leaf: fc.Arbitrary<SearchNode> = fc.oneof(
      fc.record({ type: fc.constant('term' as const), field, value }).map((n) => ({ ...n })),
      fc.record({ type: fc.constant('phrase' as const), field, value }),
      fc
        .record({ field: fc.constantFrom('amount', 'date'), from: fc.option(value, { nil: null }), to: fc.option(value, { nil: null }), fi: fc.boolean(), ti: fc.boolean() })
        .filter((r) => r.from !== null || r.to !== null)
        .map((r): SearchNode => ({ type: 'range', field: r.field, from: r.from, to: r.to, fromInclusive: r.from === null ? false : r.fi, toInclusive: r.to === null ? false : r.ti })),
    );
    const tree = fc.letrec<{ node: SearchNode }>((tie) => ({
      node: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        leaf,
        fc.array(tie('node'), { minLength: 2, maxLength: 3 }).map((children): SearchNode => ({ type: 'and', children })),
        fc.array(tie('node'), { minLength: 2, maxLength: 3 }).map((children): SearchNode => ({ type: 'or', children })),
        tie('node').map((child): SearchNode => ({ type: 'not', child })),
      ),
    })).node;
    fc.assert(
      fc.property(tree, (ast) => {
        const text = formatSearchQuery(ast);
        const r = parseSearchQuery(text);
        if (!r.ok) return text.length > SEARCH_QUERY_LIMITS.maxLength || /terms|nested/.test(r.error.message);
        // Flattening (and inside and) is the only allowed difference: compare canonical texts.
        return formatSearchQuery(r.ast) === text;
      }),
      { numRuns: 2000 },
    );
  });
});

describe('Arabic folding (T8.02)', () => {
  it('removes tashkeel and tatweel, folds alef, ya, teh marbuta and digits', () => {
    expect(foldSearchText('الإِيجَارِ')).toBe('الايجار');
    expect(foldSearchText('مدرسة الأمـــير')).toBe('مدرسه الامير');
    expect(foldSearchText('ٱلآن ى')).toBe('الان ي');
    expect(foldSearchText('٢٥٠٠ ۱۲۳')).toBe('2500 123');
    expect(foldSearchText('Résumé Acme')).toBe('Résumé Acme');
  });

  it('puts the highlight marks on the original text', () => {
    const original = 'عَقْدُ الإِيجَارِ بَيْنَ الطَّرَفَيْنِ';
    const out = remapHighlight(original, 'عقد <b>الايجار</b> بين', '<b>', '</b>');
    expect(out).toContain('<b>الإِيجَارِ</b>');
    expect(remapHighlight(original, 'unrelated', '<b>', '</b>')).toBeNull();
  });
});

describe('Arabic presentation forms (text layers of older PDFs)', () => {
  const NASS = '\uFE8D\uFEDF\uFEE8\uFEBA'; // النص
  const SALAM = '\uFEB3\uFEFC\uFEE1'; // سلام, with the lam-alef ligature

  it('folds them to base letters and leaves Latin ligatures alone', () => {
    expect(foldSearchText(NASS)).toBe('النص');
    expect(foldSearchText(SALAM)).toBe('سلام');
    expect(foldSearchText('\uFEF5')).toBe('لا');
    expect(foldSearchText('ﬁn x² ①')).toBe('ﬁn x² ①');
  });

  it('puts highlights around the original characters', () => {
    expect(remapHighlight(`هذا ${NASS} هنا`, 'هذا <b>النص</b> هنا', '<b>', '</b>')).toBe(`هذا <b>${NASS}</b> هنا`);
    expect(remapHighlight(`${SALAM} عليكم`, '<b>سلام</b> عليكم', '<b>', '</b>')).toBe(`<b>${SALAM}</b> عليكم`);
  });

  it('keeps a ligature once when a mark ends inside it', () => {
    expect(remapHighlight('\uFEFB ب', '<b>ل</b>ا ب', '<b>', '</b>')).toBe('<b>\uFEFB</b> ب');
  });
});
