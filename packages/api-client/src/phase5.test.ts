import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  createSavedSearch,
  deleteSavedSearch,
  firstMark,
  freeText,
  getRootFolder,
  inviteUser,
  listAdminFolders,
  listAdminUsers,
  listFolderChildren,
  listGroupOptions,
  listRoles,
  listSavedSearches,
  parseQuery,
  search,
  searchQueryParams,
  serializeQuery,
  splitSnippet,
  suggest,
  takeFolderOwnership,
  updateSavedSearch,
} from './index';
import { MOCK_IDS, handlers, resetMockData, setMockUser } from './mocks';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0');
  localStorage.setItem('dms.mock.sample', 'phase5');
  resetMockData();
  setMockUser('acme', 'alice');
});

async function folderId(path: string[]) {
  let id = (await getRootFolder()).id;
  for (const segment of path) id = (await listFolderChildren(id, { limit: 200 })).items.find((i) => i.name === segment)!.id;
  return id;
}

describe('query tokenizer (T5.03 client side)', () => {
  it('parses text, phrases, fuzzy, field and range terms and serializes them back', () => {
    const q = 'vendor:"Acme SA" amount:[1000 TO 5000] acmee~ "payment is due" vat date:>=2026-01-01 tag:paid';
    const terms = parseQuery(q);
    expect(terms).toEqual([
      { kind: 'field', field: 'vendor', value: 'Acme SA' },
      { kind: 'range', field: 'amount', from: '1000', to: '5000', fromInclusive: true, toInclusive: true },
      { kind: 'text', value: 'acmee', fuzzy: true },
      { kind: 'phrase', value: 'payment is due' },
      { kind: 'text', value: 'vat', fuzzy: false },
      { kind: 'range', field: 'date', from: '2026-01-01', to: null, fromInclusive: true, toInclusive: true },
      { kind: 'field', field: 'tag', value: 'paid' },
    ]);
    expect(serializeQuery(terms)).toBe(q);
    expect(freeText(terms)).toBe('acmee payment is due vat');
  });

  it('splits snippets on the literal mark markers only (no HTML parsing)', () => {
    expect(splitSnippet('Vendor: <mark>Acme</mark> SA <img src=x onerror=alert(1)>')).toEqual([
      { text: 'Vendor: ', marked: false },
      { text: 'Acme', marked: true },
      { text: ' SA <img src=x onerror=alert(1)>', marked: false },
    ]);
    expect(firstMark('a <mark>b</mark> c')).toBe('b');
    expect(firstMark('nothing')).toBeNull();
  });

  it('maps URL facet filters to the API parameters (POST when a field filter is set)', () => {
    expect(searchQueryParams({ q: 'acme', filters: { tags: ['paid', 'q4'] }, sort: 'modified' })?.toString()).toBe('q=acme&tag=paid%2Cq4&sort=-modified&limit=20');
    expect(searchQueryParams({ q: 'acme', filters: { 'field.vendor': ['Acme SA'] } })).toBeNull();
  });
});

describe('search mocks (T5.04)', () => {
  it('finds invoices by field and range, with facets and page highlights', async () => {
    const res = await search({ q: 'vendor:"Acme SA" amount:[1000 TO 5000]' });
    const names = res.items.map((i) => i.name);
    expect(names).toContain('INV-5001.pdf');
    expect(names).not.toContain('INV-5007.pdf'); // 5600
    expect(names).not.toContain('INV-5003 Globex.pdf');
    expect(res.totalEstimate).toBe(res.items.length);
    const tags = res.facets.find((f) => f.key === 'tags')!;
    expect(tags.values.find((v) => v.value === 'paid')!.count).toBeGreaterThan(0);
    expect(res.facets.find((f) => f.key === 'template')!.values[0]).toMatchObject({ label: 'Invoice' });

    const paid = await search({ q: 'vendor:"Acme SA" amount:[1000 TO 5000]', filters: { tags: ['paid'] } });
    expect(paid.totalEstimate).toBeLessThan(res.totalEstimate);
    expect(paid.items.every((i) => i.tags.includes('paid'))).toBe(true);

    const text = await search({ q: '"payment is due"' });
    const hit = text.items.find((i) => i.name === 'INV-5001.pdf')!;
    expect(hit.highlights[0]).toEqual({ page: 2, snippet: '<mark>Payment</mark> <mark>is</mark> <mark>due</mark> within 30 days of the invoice date.' });
  });

  it('fuzzy matches and scopes to a folder subtree', async () => {
    const fuzzy = await search({ q: 'acmee~' });
    expect(fuzzy.items.length).toBeGreaterThan(10);
    expect(firstMark(fuzzy.items[0]!.highlights[0]!.snippet)?.toLowerCase()).toBe('acme');
    const scope = await folderId(['Finance', 'Invoices 2026']);
    const scoped = await search({ q: 'acmee~', folderId: scope });
    expect(scoped.items.every((i) => i.folderPath.endsWith('/Finance/Invoices 2026'))).toBe(true);
    expect(scoped.totalEstimate).toBeLessThan(fuzzy.totalEstimate);
  });

  it('never returns or counts documents the caller cannot read', async () => {
    setMockUser('acme', 'bob');
    const res = await search({ q: 'acme' });
    expect(res.items.every((i) => !i.folderPath.includes('/Finance'))).toBe(true);
    expect(res.items.map((i) => i.name)).toContain('Acme settlement.pdf');
    const template = res.facets.find((f) => f.key === 'template');
    expect(template?.values.find((v) => v.label === 'Invoice')).toBeUndefined();
  });

  it('suggests completions and documents', async () => {
    const res = await suggest('acm');
    expect(res.items[0]).toMatchObject({ kind: 'query', text: 'acme' });
    expect(res.items.some((s) => s.kind === 'query' && s.text === 'vendor:"Acme SA"')).toBe(true);
  });
});

describe('saved searches (T5.05)', () => {
  it('shares with a group, runs for members, and only the owner renames or deletes', async () => {
    const saved = await createSavedSearch({
      name: 'Big Acme invoices',
      query: { q: 'vendor:"Acme SA" amount:>=1000', folderId: null, filters: {}, sort: 'relevance' },
      sharedWith: [{ type: 'group', id: MOCK_IDS.groupFinance }],
    });
    expect(saved).toMatchObject({ mine: true, sharedWith: [{ type: 'group', displayName: 'finance' }] });
    await expect(createSavedSearch({ name: 'big acme invoices', query: saved.query })).rejects.toMatchObject({ status: 409 });

    setMockUser('acme', 'maria');
    const mine = await listSavedSearches();
    expect(mine.items).toEqual([expect.objectContaining({ name: 'Big Acme invoices', mine: false })]);
    await expect(updateSavedSearch(saved.id, { name: 'x' })).rejects.toMatchObject({ status: 403 });

    setMockUser('acme', 'bob');
    expect((await listSavedSearches()).items).toEqual([]);

    setMockUser('acme', 'alice');
    expect((await updateSavedSearch(saved.id, { name: 'Acme ≥ 1000' })).name).toBe('Acme ≥ 1000');
    await deleteSavedSearch(saved.id);
    expect((await listSavedSearches()).items).toEqual([]);
  });
});

describe('invitations and admin folders (T5.07, T5.08)', () => {
  beforeEach(() => setMockUser('acme', 'admin'));

  it('invites a user (pre-provisioned, active) and answers 409 for an existing email', async () => {
    const roles = await listRoles();
    const groups = await listGroupOptions();
    const nina = await inviteUser({
      email: 'nina@acme.test',
      displayName: 'Nina',
      roleIds: [roles.items.find((r) => r.key === 'indexer')!.id],
      groupIds: [groups.items.find((g) => g.name === 'finance')!.id],
    });
    expect(nina).toMatchObject({ status: 'active', email: 'nina@acme.test', groups: [{ name: 'finance' }] });
    expect((await listAdminUsers({ q: 'nina' })).items).toHaveLength(1);
    const again = await inviteUser({ email: 'NINA@acme.test', displayName: 'Nina 2', roleIds: [], groupIds: [] }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(ApiError);
    expect(again).toMatchObject({ status: 409, code: 'EMAIL_TAKEN' });
  });

  it('lists every folder with its permissions, marks HR / Private, and takes ownership with a reason', async () => {
    const { items } = await listAdminFolders();
    expect(items[0]).toMatchObject({ path: '/', depth: 0, inherited: false });
    const priv = items.find((f) => f.path === '/HR/Private')!;
    expect(priv).toMatchObject({ depth: 2, inherited: false, callerRights: [] });
    expect(priv.entries.map((e) => e.principal.displayName)).toEqual(['hr']);
    const invoices = items.find((f) => f.path === '/Finance/Invoices 2026')!;
    expect(invoices).toMatchObject({ inherited: true, inheritedFrom: { path: '/Finance' } });

    await expect(takeFolderOwnership(priv.id, '  ')).rejects.toMatchObject({ status: 400 });
    const taken = await takeFolderOwnership(priv.id, 'Audit request #12');
    expect(taken.rights).toContain('manageAcl');
    expect(taken.entries.map((e) => e.principal.displayName)).toEqual(['hr', 'Administrator']);

    setMockUser('acme', 'alice');
    await expect(listAdminFolders()).rejects.toMatchObject({ status: 403 });
  });
});
