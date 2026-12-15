/**
 * SearchProvider contract suite (T5.06). Any adapter (Postgres today, OpenSearch later) must pass it, including the
 * leak tests: a document the caller cannot see never shows in results, the total, any facet or a suggestion.
 *
 * Usage (in a test file): `searchProviderContract('Pg', async () => harness)`. The harness seeds live documents the
 * way its backend needs (Postgres: document + folder rows, then `provider.upsert`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pred, ProviderSearchRequest, ProviderSearchResult, SearchProvider, SearchVisibility } from './types.js';

export interface ContractDoc {
  id: string;
  name: string;
  /** `open` = readable by the reader; `secret` = not. */
  acl: 'open' | 'secret';
  folder: 'a' | 'aChild' | 'b';
  status?: string;
  createdBy: 'reader' | 'other';
  tags?: string[];
  templateId?: string | null;
  fields?: Record<string, (string | number | boolean)[]>;
  fieldText?: string;
  pages?: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ContractHarness<TTx> {
  provider: SearchProvider<TTx>;
  run<T>(fn: (trx: TTx) => Promise<T>): Promise<T>;
  /** Create the live documents and index them (`provider.upsert` with their pages). */
  seed(docs: ContractDoc[]): Promise<void>;
  /** The reader's visibility (the `open` ACL only) and ids. */
  reader: SearchVisibility;
  /** Visibility of a capture reviewer who can read every ACL. */
  reviewer: SearchVisibility;
  otherUserId: string;
  /** Scope paths of the folders. */
  paths: { a: string; b: string };
  close(): Promise<void>;
}

export const T_INVOICE = '0193b3a0-0000-7000-8000-00000000a001';
export const T_SECRET = '0193b3a0-0000-7000-8000-00000000a002';
const id = (n: number) => `0193b3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;

export const CONTRACT_DOCS: ContractDoc[] = [
  { id: id(1), name: 'ACME INV-4471', acl: 'open', folder: 'a', createdBy: 'reader', tags: ['paid', 'q4'], templateId: T_INVOICE, fields: { vendor: ['Acme SA'], amount: [1240.5], date: ['2026-11-02'] }, fieldText: 'Acme SA', pages: ['Invoice from Acme SA', 'Total incl. VAT 20% <b>due</b>'] },
  { id: id(2), name: 'Globex invoice 77', acl: 'open', folder: 'aChild', createdBy: 'other', tags: ['unpaid'], templateId: T_INVOICE, fields: { vendor: ['Globex'], amount: [7800], date: ['2026-03-15'] }, fieldText: 'Globex', pages: ['Globex Corporation invoice'] },
  { id: id(3), name: 'Acme contract', acl: 'open', folder: 'b', createdBy: 'reader', tags: ['legal'], pages: ['Master services agreement between Acme and us'] },
  { id: id(4), name: 'Board minutes', acl: 'open', folder: 'b', createdBy: 'other', pages: ['The board approved the budget'], updatedAt: new Date('2020-01-01T00:00:00Z'), createdAt: new Date('2020-01-01T00:00:00Z') },
  // Hidden from the reader: every distinctive value below must never leak.
  { id: id(5), name: 'Acme salary review', acl: 'secret', folder: 'a', createdBy: 'other', tags: ['hr-secret', 'paid'], templateId: T_SECRET, fields: { vendor: ['Zorgon Ltd'], amount: [3000] }, fieldText: 'Zorgon Ltd', pages: ['Acme confidential salary grid'] },
  // In capture, uploaded by `other`: hidden from the reader, visible to a reviewer.
  { id: id(6), name: 'Acme scan pending', acl: 'open', folder: 'a', status: 'processing', createdBy: 'other', pages: ['Acme scanned page'] },
  // In capture, uploaded by the reader: visible to the reader.
  { id: id(7), name: 'My Acme upload', acl: 'open', folder: 'a', status: 'captured', createdBy: 'reader' },
];

const all: Pred = { k: 'all' };

export function searchProviderContract<TTx>(name: string, makeHarness: () => Promise<ContractHarness<TTx>>): void {
  describe(`SearchProvider contract: ${name}`, () => {
    let h: ContractHarness<TTx>;
    beforeAll(async () => {
      h = await makeHarness();
      await h.seed(CONTRACT_DOCS);
    });
    afterAll(async () => {
      await h?.close();
    });

    const search = (pred: Pred, over: Partial<ProviderSearchRequest> = {}): Promise<ProviderSearchResult> =>
      h.run((trx) => h.provider.search(trx, { pred, visibility: h.reader, rank: [], fuzzy: [], sort: 'name', offset: 0, limit: 50, facets: true, ...over }));
    const names = (r: ProviderSearchResult) => r.hits.map((x) => CONTRACT_DOCS.find((d) => d.id === x.documentId)!.name).sort();

    it('matches full text across name, fields and page text, ranked', async () => {
      const r = await search({ k: 'text', scope: 'all', mode: 'word', value: 'acme' }, { rank: [{ mode: 'word', value: 'acme' }], sort: 'relevance' });
      expect(names(r)).toEqual(['ACME INV-4471', 'Acme contract', 'My Acme upload']);
      expect(r.total).toBe(3);
      expect(r.hits.every((x, i, xs) => i === 0 || xs[i - 1]!.score >= x.score)).toBe(true);
      expect(names(await search({ k: 'text', scope: 'all', mode: 'word', value: 'corporation' }))).toEqual(['Globex invoice 77']);
    });

    it('phrase, prefix, name and content scopes', async () => {
      expect(names(await search({ k: 'text', scope: 'all', mode: 'phrase', value: 'services agreement' }))).toEqual(['Acme contract']);
      expect(names(await search({ k: 'text', scope: 'all', mode: 'phrase', value: 'agreement services' }))).toEqual([]);
      expect(names(await search({ k: 'text', scope: 'all', mode: 'prefix', value: 'glob' }))).toEqual(['Globex invoice 77']);
      expect(names(await search({ k: 'text', scope: 'name', mode: 'word', value: 'board' }))).toEqual(['Board minutes']);
      expect(names(await search({ k: 'text', scope: 'content', mode: 'word', value: 'invoice' }))).toEqual(['ACME INV-4471', 'Globex invoice 77']);
      expect(names(await search({ k: 'text', scope: 'name', mode: 'word', value: 'budget' }))).toEqual([]);
    });

    it('fuzzy: acmee~ finds Acme', async () => {
      const r = await search({ k: 'fuzzy', value: 'acmee' }, { fuzzy: ['acmee'], sort: 'relevance' });
      expect(names(r)).toEqual(['ACME INV-4471', 'Acme contract', 'My Acme upload']);
    });

    it('fields: case-insensitive equality, numeric and date ranges, prefix', async () => {
      expect(names(await search({ k: 'field', key: 'vendor', kind: 'text', op: 'eq', values: ['acme sa'] }))).toEqual(['ACME INV-4471']);
      const range = (lo: string, hi: string) => ({ lower: { value: lo, inclusive: true }, upper: { value: hi, inclusive: true } });
      expect(names(await search({ k: 'field', key: 'amount', kind: 'number', op: 'range', range: range('1000', '5000') }))).toEqual(['ACME INV-4471']);
      expect(names(await search({ k: 'field', key: 'amount', kind: 'number', op: 'range', range: { lower: { value: '7800', inclusive: false }, upper: null } }))).toEqual([]);
      expect(names(await search({ k: 'field', key: 'date', kind: 'date', op: 'range', range: range('2026-01-01', '2026-06-30') }))).toEqual(['Globex invoice 77']);
      expect(names(await search({ k: 'field', key: 'vendor', kind: 'text', op: 'prefix', value: 'glo' }))).toEqual(['Globex invoice 77']);
      expect(names(await search({ k: 'field', key: 'nope', kind: 'text', op: 'eq', values: ['x'] }))).toEqual([]);
    });

    it('tags, template, status, author, dates, AND/OR/NOT', async () => {
      expect(names(await search({ k: 'tag', value: 'PAID' }))).toEqual(['ACME INV-4471']);
      expect(names(await search({ k: 'tag', value: 'un', prefix: true }))).toEqual(['Globex invoice 77']);
      expect(names(await search({ k: 'template', ids: [T_INVOICE] }))).toEqual(['ACME INV-4471', 'Globex invoice 77']);
      expect(names(await search({ k: 'status', values: ['captured'] }))).toEqual(['My Acme upload']);
      expect(names(await search({ k: 'author', ids: [h.otherUserId] }))).toEqual(['Board minutes', 'Globex invoice 77']);
      expect(names(await search({ k: 'date', column: 'modified', range: { lower: null, upper: { value: '2021-01-01T00:00:00Z', inclusive: false } } }))).toEqual(['Board minutes']);
      const acme: Pred = { k: 'text', scope: 'all', mode: 'word', value: 'acme' };
      expect(names(await search({ k: 'and', children: [acme, { k: 'not', child: { k: 'tag', value: 'paid' } }] }))).toEqual(['Acme contract', 'My Acme upload']);
      expect(names(await search({ k: 'or', children: [{ k: 'tag', value: 'legal' }, { k: 'tag', value: 'unpaid' }] }))).toEqual(['Acme contract', 'Globex invoice 77']);
      expect((await search({ k: 'none' })).total).toBe(0);
    });

    it('scope: a folder and its subtree only', async () => {
      expect(names(await search(all, { scopePath: h.paths.a }))).toEqual(['ACME INV-4471', 'Globex invoice 77', 'My Acme upload']);
      expect(names(await search(all, { scopePath: h.paths.b }))).toEqual(['Acme contract', 'Board minutes']);
    });

    it('LEAK: hidden documents never count in results, total, facets or suggestions', async () => {
      const r = await search(all);
      expect(r.total).toBe(5);
      expect(r.hits.map((x) => x.documentId)).not.toContain(CONTRACT_DOCS[4]!.id);
      const f = r.facets!;
      expect(f.tag.map((x) => x.value)).not.toContain('hr-secret');
      expect(f.tag.find((x) => x.value === 'paid')?.count).toBe(1);
      expect(f.template.map((x) => x.value)).toEqual([T_INVOICE]);
      expect(f.status.find((x) => x.value === 'processing')).toBeUndefined();
      expect(f.author.reduce((n, x) => n + x.count, 0)).toBe(5);
      const withFields = await search(all, { facetFields: [{ key: 'vendor', kind: 'text' }] });
      expect(withFields.facets!.fields[0]!.values.map((x) => x.value).sort()).toEqual(['Acme SA', 'Globex']);
      // Matching only the hidden document gives nothing at all.
      const secret = await search({ k: 'text', scope: 'all', mode: 'word', value: 'salary' });
      expect(secret.total).toBe(0);
      expect(secret.facets!.tag).toEqual([]);
      expect(secret.facets!.modified.every((m) => m.count === 0)).toBe(true);
      expect((await search({ k: 'field', key: 'vendor', kind: 'text', op: 'eq', values: ['zorgon ltd'] })).total).toBe(0);
      expect((await search({ k: 'fuzzy', value: 'zorgon' }, { fuzzy: ['zorgon'] })).total).toBe(0);
      const docs = await h.run((trx) => h.provider.suggestDocuments(trx, { visibility: h.reader, prefix: 'acme', limit: 20 }));
      expect(docs.map((d) => d.name).sort()).toEqual(['ACME INV-4471', 'Acme contract', 'My Acme upload']);
      expect(await h.run((trx) => h.provider.suggestFieldValues(trx, { visibility: h.reader, key: 'vendor', prefix: 'z', limit: 10 }))).toEqual([]);
      expect(await h.run((trx) => h.provider.suggestFieldValues(trx, { visibility: h.reader, key: 'vendor', prefix: 'a', limit: 10 }))).toEqual(['Acme SA']);
    });

    it('LEAK: in-capture documents only for their uploader and reviewers', async () => {
      const acme: Pred = { k: 'text', scope: 'all', mode: 'word', value: 'scanned' };
      expect((await search(acme)).total).toBe(0);
      const rev = await search(acme, { visibility: h.reviewer });
      expect(rev.total).toBe(1);
      const all5 = await search({ k: 'text', scope: 'all', mode: 'word', value: 'salary' }, { visibility: h.reviewer });
      expect(all5.total).toBe(1);
    });

    it('highlights: best page number, <mark>, HTML escaped', async () => {
      const r = await search({ k: 'text', scope: 'all', mode: 'word', value: 'vat' }, { rank: [{ mode: 'word', value: 'vat' }] });
      expect(r.hits).toHaveLength(1);
      const hit = r.hits[0]!;
      expect(hit.hitPage).toBe(2);
      const content = hit.highlights.find((x) => x.field === 'content')!;
      expect(content.page).toBe(2);
      expect(content.snippet).toContain('<mark>VAT</mark>');
      // Only <mark> markup survives: page text is HTML-escaped.
      expect(content.snippet.replace(/<\/?mark>/g, '')).not.toMatch(/[<>]/);
      const named = await search({ k: 'text', scope: 'all', mode: 'word', value: 'board' }, { rank: [{ mode: 'word', value: 'board' }] });
      expect(named.hits[0]!.highlights.find((x) => x.field === 'name')?.snippet).toBe('<mark>Board</mark> minutes');
    });

    it('sorts and pages', async () => {
      const p1 = await search(all, { sort: 'name', limit: 2 });
      const p2 = await search(all, { sort: 'name', limit: 2, offset: 2 });
      expect([...p1.hits, ...p2.hits].map((x) => CONTRACT_DOCS.find((d) => d.id === x.documentId)!.name)).toEqual(['Acme contract', 'ACME INV-4471', 'Board minutes', 'Globex invoice 77']);
      const old = await search(all, { sort: 'modified', limit: 1, facets: false });
      expect(old.hits[0]!.documentId).toBe(CONTRACT_DOCS[3]!.id);
      expect(old.facets).toBeNull();
      expect(old.total).toBe(5);
    });

    it('re-indexing keeps page text unless replaced; remove drops the document', async () => {
      const d = CONTRACT_DOCS[3]!;
      await h.run(async (trx) => {
        expect(await h.provider.indexedTextVersion(trx, d.id)).not.toBeUndefined();
      });
      await h.seed([{ ...d, name: 'Board minutes renamed', pages: undefined }]);
      expect(names(await search({ k: 'text', scope: 'all', mode: 'word', value: 'budget' }))).toEqual(['Board minutes']);
      await h.run((trx) => h.provider.remove(trx, d.id));
      expect((await search({ k: 'text', scope: 'all', mode: 'word', value: 'budget' })).total).toBe(0);
      expect(await h.run((trx) => h.provider.indexedTextVersion(trx, d.id))).toBeUndefined();
    });
  });
}
