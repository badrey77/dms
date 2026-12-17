/**
 * PgSearchProvider against the SearchProvider contract suite (T5.06), on a real Postgres with forced RLS, as dms_api.
 * Plus a cross-tenant check: another tenant reading every ACL id still sees nothing.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Tx } from '@dms/db';
import { createTestDatabase, createTestTenant, stopTestDatabases, TestIssuer, type TestDatabase, type TestTenant } from '@dms/testing';
import { searchProviderContract, T_INVOICE, T_SECRET, type ContractDoc, type ContractHarness } from './contract.js';
import { PgSearchProvider } from './pg-search-provider.js';
import type { SearchVisibility } from './types.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const hex = (id: string) => id.replaceAll('-', '');

let db: TestDatabase;
let issuer: TestIssuer;
let acme: TestTenant;
let globex: TestTenant;
const ids = { reader: randomUUID(), other: randomUUID(), open: randomUUID(), secret: randomUUID(), a: randomUUID(), aChild: randomUUID(), b: randomUUID() };
let paths: Record<'a' | 'aChild' | 'b', string>;
const provider = new PgSearchProvider();

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string) =>
    createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY });
  acme = await mk('acme');
  globex = await mk('globex');
  const root = hex(acme.rootFolderId);
  paths = { a: `${root}.${hex(ids.a)}`, aChild: `${root}.${hex(ids.a)}.${hex(ids.aChild)}`, b: `${root}.${hex(ids.b)}` };
  await acme.withTenant(async (trx) => {
    const t = sql<string>`app_current_tenant()`;
    for (const u of ['reader', 'other'] as const) {
      await trx.insertInto('user').values({ tenant_id: t, id: ids[u], display_name: u, email: `${u}@acme.test`, oidc_issuer: 'test', oidc_subject: u }).execute();
    }
    await trx.insertInto('acl').values([{ tenant_id: t, id: ids.open, name: null }, { tenant_id: t, id: ids.secret, name: null }]).execute();
    await trx
      .insertInto('template')
      .values([
        { tenant_id: t, id: T_INVOICE, key: 'invoice', name: 'Invoice' },
        { tenant_id: t, id: T_SECRET, key: 'secret', name: 'Secret' },
      ])
      .execute();
    for (const [k, parent] of [['a', acme.rootFolderId], ['b', acme.rootFolderId], ['aChild', ids.a]] as const) {
      await trx.insertInto('folder').values({ tenant_id: t, id: ids[k], parent_id: parent, name: k, path: paths[k], acl_id: ids.open, acl_inherited: false }).execute();
    }
  });
});

afterAll(async () => {
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

const visibility = (who: 'reader' | 'reviewer'): SearchVisibility =>
  who === 'reader' ? { readableAclIds: [ids.open], userId: ids.reader, seesCapture: false } : { readableAclIds: [ids.open, ids.secret], userId: ids.other, seesCapture: true };

async function seed(trx: Tx, d: ContractDoc): Promise<void> {
  const t = sql<string>`app_current_tenant()`;
  const aclId = d.acl === 'open' ? ids.open : ids.secret;
  const createdBy = d.createdBy === 'reader' ? ids.reader : ids.other;
  const status = (d.status ?? 'active') as never;
  const createdAt = d.createdAt ?? new Date();
  const updatedAt = d.updatedAt ?? new Date();
  const row = { folder_id: ids[d.folder], acl_id: aclId, name: d.name, status, created_by: createdBy, template_id: d.templateId ?? null, created_at: createdAt, updated_at: updatedAt };
  await trx
    .insertInto('document')
    .values({ tenant_id: t, id: d.id, ...row })
    .onConflict((oc) => oc.columns(['tenant_id', 'id']).doUpdateSet(row))
    .execute();
  const versionId = randomUUID();
  await provider.upsert(
    trx,
    {
      documentId: d.id,
      folderId: ids[d.folder],
      folderPath: paths[d.folder],
      aclId,
      status: d.status ?? 'active',
      createdBy,
      templateId: d.templateId ?? null,
      name: d.name,
      tags: d.tags ?? [],
      fields: d.fields ?? {},
      fieldText: d.fieldText ?? '',
      versionId: null,
      versionNo: null,
      mime: 'application/pdf',
      pageCount: d.pages?.length ?? null,
      createdAt,
      updatedAt,
    },
    d.pages ? { versionId, pages: d.pages.map((text, i) => ({ pageNo: i + 1, text })) } : undefined,
  );
}

searchProviderContract('PgSearchProvider', async (): Promise<ContractHarness<Tx>> => ({
  provider,
  run: (fn) => acme.withTenant(fn),
  seed: (docs) =>
    acme.withTenant(async (trx) => {
      for (const d of docs) await seed(trx, d);
    }),
  reader: visibility('reader'),
  reviewer: visibility('reviewer'),
  otherUserId: ids.other,
  paths: { a: paths.a, b: paths.b },
  close: async () => undefined,
}));

describe('PgSearchProvider tenant isolation', () => {
  it('another tenant sees nothing even with every ACL id of the first one', async () => {
    const r = await globex.withTenant((trx) =>
      provider.search(trx, { pred: { k: 'all' }, visibility: { readableAclIds: [ids.open, ids.secret], userId: ids.other, seesCapture: true }, rank: [], fuzzy: [], sort: 'name', offset: 0, limit: 50, facets: true }),
    );
    expect(r.total).toBe(0);
    expect(r.facets!.tag).toEqual([]);
    expect(await globex.withTenant((trx) => provider.listIds(trx, null, 100))).toEqual([]);
  });

  it('a stale projection never leaks: the live document ACL wins', async () => {
    const docId = randomUUID();
    await acme.withTenant(async (trx) => {
      await seed(trx, { id: docId, name: 'Moved to secret', acl: 'open', folder: 'b', createdBy: 'other', pages: ['quokka'] });
      // The document moves to the secret ACL; the indexer has not caught up yet.
      await trx.updateTable('document').set({ acl_id: ids.secret }).where('id', '=', docId).execute();
    });
    const q = { pred: { k: 'text' as const, scope: 'all' as const, mode: 'word' as const, value: 'quokka' }, rank: [], fuzzy: [], sort: 'name' as const, offset: 0, limit: 10, facets: true };
    expect((await acme.withTenant((trx) => provider.search(trx, { ...q, visibility: visibility('reader') }))).total).toBe(0);
    expect((await acme.withTenant((trx) => provider.search(trx, { ...q, visibility: visibility('reviewer') }))).total).toBe(1);
    await acme.withTenant((trx) => provider.updatePlacement(trx, [{ documentId: docId, folderId: ids.b, folderPath: paths.b, aclId: ids.secret, status: 'active' }]));
    const row = await acme.withTenant((trx) => trx.selectFrom('search_document').select('acl_id').where('id', '=', docId).executeTakeFirstOrThrow());
    expect(row.acl_id).toBe(ids.secret);
  });
});

describe('Arabic search (T8.02)', () => {
  const docId = randomUUID();
  const page = 'عَقْدُ الإِيجَارِ بَيْنَ الطَّرَفَيْنِ\nالمَبْلَغ ٢٥٠٠ درهم\nمدرسة الأمـــير';
  const find = async (value: string, mode: 'word' | 'phrase' = 'word') => {
    const r = await acme.withTenant((trx) =>
      provider.search(trx, {
        pred: { k: 'text', scope: 'all', mode, value },
        visibility: visibility('reviewer'),
        rank: [{ scope: 'all', mode, value }],
        fuzzy: [],
        sort: 'relevance',
        offset: 0,
        limit: 10,
        facets: false,
      } as never),
    );
    return r;
  };
  beforeAll(async () => {
    await acme.withTenant((trx) => seed(trx, { id: docId, name: 'عقد', acl: 'open', folder: 'a', createdBy: 'other', pages: [page] }));
  });

  it.each([
    ['with diacritics', 'الإِيجَارِ'],
    ['without diacritics', 'الايجار'],
    ['another alef form', 'الأيجار'],
    ['alef with madda', 'ٱلايجار'],
    ['teh marbuta as heh', 'مدرسه'],
    ['tatweel in the query', 'الأمـير'],
    ['ASCII digits for Arabic-Indic', '2500'],
    ['Persian digits', '۲۵۰۰'],
  ])('finds the page by a word %s', async (_n, word) => {
    expect((await find(word)).total).toBe(1);
  });

  it('finds a phrase typed without diacritics', async () => {
    expect((await find('عقد الايجار', 'phrase')).total).toBe(1);
  });

  it('the snippet keeps the original Arabic text with its marks', async () => {
    const r = await find('الايجار');
    const h = (r as unknown as { hits: { highlights: { snippet: string }[] }[] }).hits?.[0]?.highlights;
    const snippet = h?.map((x) => x.snippet).join(' ') ?? '';
    expect(snippet).toContain('الإِيجَارِ');
    expect(snippet).toMatch(/<mark>[^<]*الإِيجَارِ[^<]*<\/mark>/);
  });

  it('the folded query is a plan-time constant, not evaluated per row (EXPLAIN under forced RLS)', async () => {
    const plan = await acme.withTenant(async (trx) => {
      const r = await sql<{ 'QUERY PLAN': unknown }>`explain (format json)
        select id from search_page where tsv @@ plainto_tsquery('dms_search'::regconfig, dms_fold('الأيجار'))`.execute(trx);
      return JSON.stringify(r.rows[0]!['QUERY PLAN']);
    });
    // Under forced RLS the planner filters on tsv (leakproof limit noted in migration 0020), as before; dms_fold adds no per-row call.
    expect(plan).toContain("'الايجار'");
    expect(plan).not.toContain('dms_fold');
  });
});
