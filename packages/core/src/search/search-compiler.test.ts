import { describe, expect, it } from 'vitest';
import { AppError } from '../platform/errors.js';
import { SearchCompiler, type SearchCatalog } from './search-compiler.js';

const INV = '0193b3a0-0000-7000-8000-00000000a001';
const ALICE = '0193b3a0-0000-7000-8000-00000000b001';
const catalog: SearchCatalog = {
  templates: [{ id: INV, key: 'invoice', name: 'Invoice' }],
  fields: [
    { key: 'vendor', label: 'Vendor', type: 'text', templateId: INV, position: 0 },
    { key: 'amount', label: 'Amount', type: 'money', templateId: INV, position: 1 },
    { key: 'due', label: 'Due', type: 'date', templateId: INV, position: 2 },
    { key: 'paid', label: 'Paid', type: 'boolean', templateId: INV, position: 3 },
    { key: 'received', label: 'Received', type: 'datetime', templateId: INV, position: 4 },
    { key: 'approver', label: 'Approver', type: 'user', templateId: INV, position: 5 },
  ],
  resolveUsers: async (v) => (v.toLowerCase() === 'alice@acme.test' ? [ALICE] : []),
};
const compile = (q: string, opts: { fuzzy?: boolean } = {}, filters?: Parameters<SearchCompiler['compile']>[1]) => new SearchCompiler(catalog).compile(q, filters, opts);
const fails = async (q: string, re: RegExp) => {
  const e = await compile(q).catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe('SEARCH_QUERY_INVALID');
  expect((e as AppError).message).toMatch(re);
};

describe('SearchCompiler (T5.04)', () => {
  it('empty query matches everything, default sort not relevance', async () => {
    const c = await compile('');
    expect(c.pred).toEqual({ k: 'all' });
    expect(c.hasText).toBe(false);
  });

  it('demo step 2: vendor phrase and amount range', async () => {
    const c = await compile('vendor:"Acme SA" amount:[1000 TO 5000]');
    expect(c.pred).toEqual({
      k: 'and',
      children: [
        { k: 'field', key: 'vendor', kind: 'text', op: 'eq', values: ['Acme SA'] },
        { k: 'field', key: 'amount', kind: 'number', op: 'range', range: { lower: { value: '1000', inclusive: true }, upper: { value: '5000', inclusive: true } } },
      ],
    });
    expect(c.hasText).toBe(false);
  });

  it('demo step 3: acmee~ is fuzzy and ranks by similarity', async () => {
    const c = await compile('acmee~');
    expect(c.pred).toEqual({ k: 'fuzzy', value: 'acmee' });
    expect(c.fuzzy).toEqual(['acmee']);
    expect(c.hasText).toBe(true);
  });

  it('free text ranks; NOT terms do not; fuzzy switch ORs a fuzzy match', async () => {
    const c = await compile('invoice -draft');
    expect(c.rank).toEqual([{ mode: 'word', value: 'invoice' }]);
    const f = await compile('acme', { fuzzy: true });
    expect(f.pred).toEqual({ k: 'or', children: [{ k: 'text', scope: 'all', mode: 'word', value: 'acme' }, { k: 'fuzzy', value: 'acme' }] });
  });

  it('special fields', async () => {
    expect((await compile('template:Invoice')).pred).toEqual({ k: 'template', ids: [INV] });
    expect((await compile('template:Invoice')).templateIds).toEqual([INV]);
    expect((await compile('type:nope')).pred).toEqual({ k: 'none' });
    expect((await compile('tag:paid')).pred).toEqual({ k: 'tag', value: 'paid' });
    expect((await compile('status:Active')).pred).toEqual({ k: 'status', values: ['active'] });
    expect((await compile('author:alice@acme.test')).pred).toEqual({ k: 'author', ids: [ALICE] });
    expect((await compile('author:nobody')).pred).toEqual({ k: 'none' });
    expect((await compile('modified:2026-11-02')).pred).toEqual({
      k: 'date',
      column: 'modified',
      range: { lower: { value: '2026-11-02', inclusive: true }, upper: { value: '2026-11-03', inclusive: false } },
    });
    expect((await compile('created<=2026-12-31')).pred).toMatchObject({ k: 'date', column: 'created', range: { lower: null, upper: { value: '2027-01-01', inclusive: false } } });
    expect((await compile('content:"services agreement"')).pred).toEqual({ k: 'text', scope: 'content', mode: 'phrase', value: 'services agreement' });
  });

  it('typed template fields', async () => {
    expect((await compile('paid:true')).pred).toEqual({ k: 'field', key: 'paid', kind: 'boolean', op: 'eq', values: ['true'] });
    expect((await compile('received:2026-11-02')).pred).toMatchObject({ k: 'field', key: 'received', op: 'range' });
    expect((await compile('approver:alice@acme.test')).pred).toEqual({ k: 'field', key: 'approver', kind: 'user', op: 'eq', values: [ALICE] });
    expect((await compile('vendor:acm*')).pred).toEqual({ k: 'field', key: 'vendor', kind: 'text', op: 'prefix', value: 'acm' });
    expect((await compile('due:>=2026-01-01')).pred).toMatchObject({ k: 'field', kind: 'date', op: 'range' });
  });

  it('filters: facets ANDed, values ORed, field facets typed', async () => {
    const c = await compile('', {}, { template: [INV], tag: ['a', 'b'], fields: { vendor: ['Acme SA'] }, modified: '30d' });
    expect(c.templateIds).toEqual([INV]);
    expect(c.pred).toMatchObject({
      k: 'and',
      children: [
        { k: 'template', ids: [INV] },
        { k: 'or', children: [{ k: 'tag', value: 'a' }, { k: 'tag', value: 'b' }] },
        { k: 'date', column: 'modified' },
        { k: 'field', key: 'vendor', op: 'eq', values: ['Acme SA'] },
      ],
    });
  });

  it('rejects invalid queries with SEARCH_QUERY_INVALID', async () => {
    await fails('"open', /phrase/);
    await fails('nope:x', /Unknown field "nope"/);
    await fails('vendor:[a TO b]', /ranges work on numbers and dates/);
    await fails('amount:[x TO 5]', /not a number/);
    await fails('due:2026-13-45', /not a date/);
    await fails('paid:maybe', /true or false/);
    await fails('status:bogus', /Unknown status/);
    await fails('amount:12*', /text fields only/);
    await fails('name:[a TO b]', /does not take a range/);
    await expect(new SearchCompiler(catalog).compile('', { fields: { nope: ['x'] } })).rejects.toThrow(/Unknown field/);
  });
});
