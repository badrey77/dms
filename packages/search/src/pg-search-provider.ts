/**
 * PgSearchProvider (T5.02/T5.04): Postgres FTS on `search_document` / `search_page` (migration 0020).
 *
 * Visibility is checked against the **live** `document` and `folder` rows (acl_id, status, trash, creator), not the
 * projection: Postgres shares the database with the repository, so there is no window where a lagging projection
 * shows a document the caller can no longer read. Results, the total and every facet come from one `hits` set.
 *
 * Forced RLS (D-33): `@@`, `<@` and trigram functions are not LEAKPROOF, so the planner applies them as filters after
 * the tenant (and `acl_id = any(…)`, leakproof uuid equality) restriction rather than as index conditions.
 */
import { IN_CAPTURE } from '@dms/domain/lifecycle';
import { foldSearchText, hasArabicScript, remapHighlight } from '@dms/domain/search-query';
import { sql, type Tx } from '@dms/db';
import type { RawBuilder } from 'kysely';
import type {
  SearchVisibility,
  FacetCount,
  FieldKind,
  Pred,
  ProviderFacets,
  ProviderHighlight,
  ProviderSearchRequest,
  ProviderSearchResult,
  RangeBounds,
  RankTerm,
  SearchDocProjection,
  SearchPageText,
  SearchPlacement,
  SearchProvider,
  SuggestRequest,
} from './types.js';

export const SEARCH_CONFIG = 'dms_search';
/** Page text folded into the document tsvector (tsvector max is 1 MB). */
export const MAX_CONTENT_CHARS = 500_000;
/** Page text kept per page for snippets. */
export const MAX_PAGE_CHARS = 100_000;
export const FUZZY_THRESHOLD = 0.45;
const FACET_LIMIT = 50;
const FIELD_FACET_LIMIT = 20;
const START = '\u0001';
const STOP = '\u0002';

type Sql = RawBuilder<unknown>;
const cfg = sql.raw(`'${SEARCH_CONFIG}'::regconfig`);

/**
 * A name's words split like the query side (`lexemes`): the text parser keeps "report.pdf" or "a_b" as one token,
 * so "report" would not match a document named "report.pdf" without these extra lexemes.
 */
const wordsOnly = (v: string) => foldSearchText(v).replace(/[^\p{L}\p{N}]+/gu, ' ');
const nameTsv = (col: Sql) => sql`(to_tsvector(${cfg}, dms_fold(${col})) || to_tsvector(${cfg}, regexp_replace(dms_fold(${col}), '[^[:alnum:]]+', ' ', 'g')))`;

/** Letters and digits only, for building `to_tsquery` input safely. */
function lexemes(v: string): string[] {
  return foldSearchText(v)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** A tsquery for one term, or null when it has nothing searchable. */
export function tsQuery(mode: RankTerm['mode'], value: string): Sql | null {
  if (mode === 'phrase') return lexemes(value).length ? sql`phraseto_tsquery(${cfg}, dms_fold(${value}))` : null;
  if (mode === 'prefix') {
    const words = lexemes(value);
    if (!words.length) return null;
    const q = words.map((w, i) => (i === words.length - 1 ? `${w}:*` : w)).join(' <-> ');
    return sql`to_tsquery(${cfg}, ${q})`;
  }
  return lexemes(value).length ? sql`plainto_tsquery(${cfg}, dms_fold(${value}))` : null;
}

function likePrefix(v: string): string {
  return `${v.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function rangeSql(expr: Sql, r: RangeBounds, cast: string): Sql {
  const parts: Sql[] = [];
  const c = sql.raw(cast);
  if (r.lower) parts.push(r.lower.inclusive ? sql`${expr} >= ${r.lower.value}::${c}` : sql`${expr} > ${r.lower.value}::${c}`);
  if (r.upper) parts.push(r.upper.inclusive ? sql`${expr} <= ${r.upper.value}::${c}` : sql`${expr} < ${r.upper.value}::${c}`);
  return parts.length ? sql`(${sql.join(parts, sql` and `)})` : sql`true`;
}

const KIND_CAST: Record<FieldKind, string> = { text: 'text', number: 'numeric', date: 'date', datetime: 'timestamptz', boolean: 'boolean', user: 'text' };

/**
 * A field value as SQL. jsonb_array_elements_text gives the scalar as text; the same key may have another type in
 * another template, so casts are guarded (a non-matching value is null, never a cast error).
 */
function fieldValue(kind: FieldKind): Sql {
  switch (kind) {
    case 'text':
    case 'user':
      return sql`lower(fv.v)`;
    case 'number':
      return sql`(case when fv.v ~ '^-?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?$' then fv.v::numeric end)`;
    case 'date':
      return sql`(case when fv.v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' then left(fv.v, 10)::date end)`;
    case 'datetime':
      return sql`(case when fv.v ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' then fv.v::timestamptz end)`;
    case 'boolean':
      return sql`(case when fv.v in ('true', 'false') then fv.v::boolean end)`;
  }
}

/** SQL predicate over `sd` (search_document) and `d` (live document). */
export function predSql(p: Pred, viewer?: Sql): Sql {
  switch (p.k) {
    case 'all':
      return sql`true`;
    case 'none':
      return sql`false`;
    case 'and':
    case 'or':
      if (!p.children.length) return p.k === 'and' ? sql`true` : sql`false`;
      return sql`(${sql.join(p.children.map((c) => predSql(c, viewer)), p.k === 'and' ? sql` and ` : sql` or `)})`;
    case 'not':
      return sql`(not ${predSql(p.child, viewer)})`;
    case 'text': {
      const q = tsQuery(p.mode, p.value);
      if (!q) return sql`false`;
      if (p.scope === 'name') return sql`(${nameTsv(sql`sd.name`)} @@ ${q})`;
      // Redacted documents (Phase 11): `tsv` is the redacted text; the original (`orig_tsv`) matches only for VIEW_UNREDACTED holders.
      if (p.scope === 'content')
        return viewer
          ? sql`exists (select 1 from search_page sp where sp.document_id = sd.id and (sp.tsv @@ ${q} or (${viewer} and sp.orig_tsv @@ ${q})))`
          : sql`exists (select 1 from search_page sp where sp.document_id = sd.id and sp.tsv @@ ${q})`;
      return viewer ? sql`(sd.tsv @@ ${q} or (${viewer} and sd.orig_tsv @@ ${q}))` : sql`(sd.tsv @@ ${q})`;
    }
    case 'fuzzy':
      return sql`(word_similarity(${p.value.toLowerCase()}, lower(sd.meta_text)) >= ${FUZZY_THRESHOLD})`;
    case 'tag':
      return p.prefix
        ? sql`exists (select 1 from unnest(sd.tags) t(v) where lower(t.v) like ${likePrefix(p.value)})`
        : sql`exists (select 1 from unnest(sd.tags) t(v) where lower(t.v) = ${p.value.toLowerCase()})`;
    case 'template':
      return p.ids.length ? sql`(sd.template_id = any(${sql.val(p.ids)}::uuid[]))` : sql`false`;
    case 'status':
      return p.values.length ? sql`(d.status::text = any(${sql.val(p.values)}::text[]))` : sql`false`;
    case 'author':
      return p.ids.length ? sql`(d.created_by = any(${sql.val(p.ids)}::uuid[]))` : sql`false`;
    case 'date':
      return rangeSql(p.column === 'created' ? sql`d.created_at` : sql`d.updated_at`, p.range, 'timestamptz');
    case 'field': {
      const elems = sql`jsonb_array_elements_text(coalesce(sd.fields -> ${p.key}, '[]'::jsonb)) fv(v)`;
      if (p.op === 'eq') {
        if (!p.values.length) return sql`false`;
        const vals = p.kind === 'text' || p.kind === 'user' ? p.values.map((v) => v.toLowerCase()) : p.values;
        return sql`exists (select 1 from ${elems} where ${fieldValue(p.kind)} = any(${sql.val(vals)}::${sql.raw(KIND_CAST[p.kind])}[]))`;
      }
      if (p.op === 'range') return sql`exists (select 1 from ${elems} where ${rangeSql(fieldValue(p.kind), p.range, KIND_CAST[p.kind])})`;
      if (p.op === 'prefix') return sql`exists (select 1 from ${elems} where lower(fv.v) like ${likePrefix(p.value)})`;
      return sql`exists (select 1 from ${elems} where word_similarity(${p.value.toLowerCase()}, lower(fv.v)) >= ${FUZZY_THRESHOLD})`;
    }
  }
}

function rankQuery(terms: RankTerm[]): Sql | null {
  const qs = terms.map((t) => tsQuery(t.mode, t.value)).filter((q): q is Sql => q !== null);
  if (!qs.length) return null;
  return sql`(${sql.join(qs, sql` || `)})`;
}

/** Escape HTML, then turn the private markers into <mark>. */
export function snippetHtml(raw: string): string {
  const esc = raw.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  return esc.replaceAll(START, '<mark>').replaceAll(STOP, '</mark>').replace(/\s+/g, ' ').trim();
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/**
 * Name highlight for fuzzy terms (`acmee~`), which have no tsquery for `ts_headline`: the words of the name within
 * edit distance 1 (2 for terms longer than 5) of a term are marked. Null when nothing is close.
 */
export function fuzzyNameSnippet(name: string, terms: readonly string[]): string | null {
  const ts = terms.flatMap(lexemes);
  if (!ts.length) return null;
  let marked = false;
  const raw = name.replace(/[\p{L}\p{N}]+/gu, (w) => {
    const lw = w.toLowerCase();
    if (!ts.some((t) => lw === t || editDistance(lw, t) <= (t.length > 5 ? 2 : 1))) return w;
    marked = true;
    return `${START}${w}${STOP}`;
  });
  return marked ? snippetHtml(raw) : null;
}

/** The snippet on the original text (tashkeel, alef forms, digits as written) when the folded text differs from it. */
const original = (r: { snip: string; orig: string | null }): string => (r.orig ? (remapHighlight(r.orig, r.snip, START, STOP) ?? r.snip) : r.snip);
const HEADLINE_OPTS = sql`'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', MaxWords=20, MinWords=8, MaxFragments=2, FragmentDelimiter=" … "'`;
const NAME_HEADLINE_OPTS = sql`'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', HighlightAll=true'`;

/** True for a redacted document whose original text the caller may search: VIEW_UNREDACTED on its ACL (alias `sd`). */
function viewerSql(v: Pick<SearchVisibility, 'unredactedAclIds'>): Sql {
  return sql`(sd.redacted and sd.acl_id = any(${sql.val([...(v.unredactedAclIds ?? [])])}::uuid[]))`;
}

export class PgSearchProvider implements SearchProvider<Tx> {
  /** The visible document set (live rows), filtered by the predicate and scope. Aliases: sd, d, f. */
  private base(req: Pick<ProviderSearchRequest, 'pred' | 'visibility' | 'scopePath'>): Sql {
    const v = req.visibility;
    return sql`
      from search_document sd
      join document d on d.id = sd.id and d.deleted_at is null
      join folder f on f.id = d.folder_id and f.deleted_at is null
     where d.acl_id = any(${sql.val([...v.readableAclIds])}::uuid[])
       and d.status <> 'trashed'
       and (${v.seesCapture} or d.status <> all(${sql.val([...IN_CAPTURE])}::doc_status[]) or d.created_by = ${v.userId}::uuid)
       ${req.scopePath ? sql`and f.path <@ ${req.scopePath}::ltree` : sql``}
       and ${predSql(req.pred, viewerSql(v))}`;
  }

  async search(trx: Tx, req: ProviderSearchRequest): Promise<ProviderSearchResult> {
    const rq = rankQuery(req.rank);
    const fuzzyBoost = req.fuzzy.length
      ? sql` + greatest(${sql.join(req.fuzzy.map((f) => sql`word_similarity(${f.toLowerCase()}, lower(sd.meta_text))`))})`
      : sql``;
    const score = rq ? sql`(ts_rank_cd(sd.tsv, ${rq}, 1)${fuzzyBoost})` : req.fuzzy.length ? sql`(0${fuzzyBoost})` : sql`0`;
    const order = {
      relevance: sql`score desc, d.updated_at desc, sd.id`,
      name: sql`lower(sd.name), sd.id`,
      '-name': sql`lower(sd.name) desc, sd.id`,
      modified: sql`d.updated_at, sd.id`,
      '-modified': sql`d.updated_at desc, sd.id`,
      created: sql`d.created_at, sd.id`,
      '-created': sql`d.created_at desc, sd.id`,
    }[req.sort];
    const base = this.base(req);
    const page = await sql<{ id: string; score: number; template_id: string | null; tags: string[]; fields: Record<string, (string | number | boolean)[]> }>`
      select sd.id, ${score}::float8 as score, sd.template_id, sd.tags, sd.fields ${base}
       order by ${order}
       offset ${req.offset} limit ${req.limit}`.execute(trx);
    const ids = page.rows.map((r) => r.id);
    const [highlights, agg] = await Promise.all([
      this.highlights(trx, ids, rq, req.fuzzy, viewerSql(req.visibility)),
      req.facets ? this.facets(trx, base, req.facetFields ?? []) : this.count(trx, base).then((total) => ({ total, facets: null })),
    ]);
    return {
      hits: page.rows.map((r) => {
        const h = highlights.get(r.id) ?? [];
        return { documentId: r.id, score: Number(r.score), hitPage: h.find((x) => x.field === 'content')?.page ?? null, highlights: h, templateId: r.template_id, tags: r.tags, fields: r.fields };
      }),
      total: agg.total,
      facets: agg.facets,
    };
  }

  private async count(trx: Tx, base: Sql): Promise<number> {
    const r = await sql<{ n: string }>`select count(*) as n ${base}`.execute(trx);
    return Number(r.rows[0]!.n);
  }

  private async facets(trx: Tx, base: Sql, fields: { key: string; kind: FieldKind }[]): Promise<{ total: number; facets: ProviderFacets }> {
    const fieldAggs = fields.map(
      (f) => sql`(select coalesce(json_agg(x), '[]'::json) from (
          select fv.v as value, count(distinct h.id) as count
            from hits h, jsonb_array_elements_text(coalesce(h.fields -> ${f.key}, '[]'::jsonb)) fv(v)
           group by fv.v order by count(distinct h.id) desc, fv.v limit ${FIELD_FACET_LIMIT}) x)`,
    );
    const r = await sql<{
      total: string;
      template: FacetCount[];
      tag: FacetCount[];
      status: FacetCount[];
      author: FacetCount[];
      modified: { d7: string; d30: string; d365: string; older: string };
      fields: FacetCount[][] | null;
    }>`
      with hits as materialized (select sd.id, sd.template_id, sd.tags, sd.fields, d.status, d.created_by, d.updated_at ${base})
      select (select count(*) from hits) as total,
        (select coalesce(json_agg(x), '[]'::json) from (
           select template_id::text as value, count(*) as count from hits where template_id is not null
            group by template_id order by count(*) desc limit ${FACET_LIMIT}) x) as template,
        (select coalesce(json_agg(x), '[]'::json) from (
           select min(t.v) as value, count(distinct h.id) as count from hits h, unnest(h.tags) t(v)
            group by lower(t.v) order by count(distinct h.id) desc, min(t.v) limit ${FACET_LIMIT}) x) as tag,
        (select coalesce(json_agg(x), '[]'::json) from (
           select status::text as value, count(*) as count from hits group by status order by count(*) desc) x) as status,
        (select coalesce(json_agg(x), '[]'::json) from (
           select created_by::text as value, count(*) as count from hits where created_by is not null
            group by created_by order by count(*) desc limit ${FACET_LIMIT}) x) as author,
        (select json_build_object(
           'd7', count(*) filter (where updated_at >= now() - interval '7 days'),
           'd30', count(*) filter (where updated_at >= now() - interval '30 days'),
           'd365', count(*) filter (where updated_at >= now() - interval '365 days'),
           'older', count(*) filter (where updated_at < now() - interval '365 days')) from hits) as modified,
        ${fieldAggs.length ? sql`json_build_array(${sql.join(fieldAggs)})` : sql`null::json`} as fields`.execute(trx);
    const row = r.rows[0]!;
    const n = (xs: FacetCount[]) => xs.map((x) => ({ value: String(x.value), count: Number(x.count) }));
    const m = row.modified;
    return {
      total: Number(row.total),
      facets: {
        template: n(row.template),
        tag: n(row.tag),
        status: n(row.status),
        author: n(row.author),
        modified: [
          { value: '7d', count: Number(m.d7) },
          { value: '30d', count: Number(m.d30) },
          { value: '365d', count: Number(m.d365) },
          { value: 'older', count: Number(m.older) },
        ],
        fields: fields.map((f, i) => ({ key: f.key, values: n(row.fields?.[i] ?? []) })),
      },
    };
  }

  private async highlights(trx: Tx, ids: string[], rq: Sql | null, fuzzy: readonly string[] = [], viewer: Sql = sql`false`): Promise<Map<string, ProviderHighlight[]>> {
    const out = new Map<string, ProviderHighlight[]>();
    if (!ids.length) return out;
    const idList = sql`${sql.val(ids)}::uuid[]`;
    if (fuzzy.length) {
      const rows = await sql<{ id: string; name: string }>`select sd.id, sd.name from search_document sd where sd.id = any(${idList})`.execute(trx);
      for (const r of rows.rows) {
        const snippet = fuzzyNameSnippet(r.name, fuzzy);
        if (snippet) out.set(r.id, [{ field: 'name', page: null, snippet }]);
      }
    }
    if (!rq) return out;
    const [pages, names] = await Promise.all([
      // A redacted document's snippet comes from the redacted text unless the caller may read the original (Phase 11).
      sql<{ document_id: string; page_no: number; snip: string; orig: string | null }>`
        select distinct on (sp.document_id) sp.document_id, sp.page_no,
               ts_headline(${cfg}, dms_fold(case when ${viewer} and sp.orig_text is not null then sp.orig_text else sp.text end), ${rq}, ${HEADLINE_OPTS}) as snip,
               case when (case when ${viewer} and sp.orig_text is not null then sp.orig_text else sp.text end) <> dms_fold(case when ${viewer} and sp.orig_text is not null then sp.orig_text else sp.text end)
                    then (case when ${viewer} and sp.orig_text is not null then sp.orig_text else sp.text end) end as orig
          from search_page sp
          join search_document sd on sd.id = sp.document_id
         where sp.document_id = any(${idList}) and (sp.tsv @@ ${rq} or (${viewer} and sp.orig_tsv @@ ${rq}))
         order by sp.document_id, ts_rank_cd(case when ${viewer} and sp.orig_tsv is not null then sp.orig_tsv else sp.tsv end, ${rq}) desc, sp.page_no`.execute(trx),
      sql<{ id: string; snip: string; orig: string | null }>`
        select sd.id, ts_headline(${cfg}, dms_fold(sd.name), ${rq}, ${NAME_HEADLINE_OPTS}) as snip,
               case when sd.name <> dms_fold(sd.name) then sd.name end as orig
          from search_document sd
         where sd.id = any(${idList}) and ${nameTsv(sql`sd.name`)} @@ ${rq}`.execute(trx),
    ]);
    // A tsquery name highlight replaces the fuzzy one (it marks every term).
    for (const r of names.rows) out.set(r.id, [{ field: 'name', page: null, snippet: snippetHtml(original(r)) }]);
    for (const r of pages.rows) {
      const list = out.get(r.document_id) ?? [];
      list.push({ field: 'content', page: r.page_no, snippet: snippetHtml(original(r)) });
      out.set(r.document_id, list);
    }
    return out;
  }

  async suggestDocuments(trx: Tx, req: SuggestRequest): Promise<{ documentId: string; name: string }[]> {
    const p = req.prefix.toLowerCase();
    const r = await sql<{ id: string; name: string }>`
      select sd.id, sd.name ${this.base({ pred: { k: 'all' }, visibility: req.visibility })}
         and (${hasArabicScript(p) ? sql`dms_fold(lower(sd.name)) like ${`%${likePrefix(foldSearchText(p))}`}` : sql`false`} or lower(sd.name) like ${likePrefix(p)} or lower(sd.name) like ${`%${likePrefix(p).slice(0, -1)}%`} or word_similarity(${p}, lower(sd.name)) >= ${FUZZY_THRESHOLD})
       order by (lower(sd.name) like ${likePrefix(p)}) desc, word_similarity(${p}, lower(sd.name)) desc, lower(sd.name)
       limit ${req.limit}`.execute(trx);
    return r.rows.map((x) => ({ documentId: x.id, name: x.name }));
  }

  async suggestFieldValues(trx: Tx, req: SuggestRequest & { key: string }): Promise<string[]> {
    const r = await sql<{ v: string }>`
      select min(fv.v) as v
        from (select sd.fields ${this.base({ pred: { k: 'all' }, visibility: req.visibility })}) s,
             jsonb_array_elements_text(coalesce(s.fields -> ${req.key}, '[]'::jsonb)) fv(v)
       where lower(fv.v) like ${likePrefix(req.prefix)}
       group by lower(fv.v)
       order by count(*) desc, min(fv.v)
       limit ${req.limit}`.execute(trx);
    return r.rows.map((x) => x.v);
  }

  async upsert(trx: Tx, doc: SearchDocProjection, pages?: { versionId: string; pages: SearchPageText[]; original?: SearchPageText[] }): Promise<void> {
    const metaText = [doc.name, ...doc.tags, doc.fieldText].filter(Boolean).join(' ');
    // The stored page rows: `text` is what callers without VIEW_UNREDACTED search; `orig_text` is set only for redacted documents.
    let rows: { pageNo: number; text: string; orig: string | null }[];
    let redacted: boolean;
    if (pages) {
      await trx.deleteFrom('search_page').where('document_id', '=', doc.documentId).execute();
      const original = pages.original;
      redacted = original !== undefined;
      if (original) {
        const shown = new Map(pages.pages.map((p) => [p.pageNo, p.text]));
        rows = original.map((p) => ({ pageNo: p.pageNo, text: shown.get(p.pageNo) ?? '', orig: p.text }));
      } else {
        rows = pages.pages.map((p) => ({ pageNo: p.pageNo, text: p.text, orig: null }));
      }
    } else {
      const kept = await trx.selectFrom('search_page').select(['page_no as pageNo', 'text', 'orig_text as orig']).where('document_id', '=', doc.documentId).orderBy('page_no').execute();
      rows = kept;
      const prev = await trx.selectFrom('search_document').select('redacted').where('id', '=', doc.documentId).executeTakeFirst();
      redacted = prev?.redacted ?? false;
    }
    const contentOf = (pick: (r: { text: string; orig: string | null }) => string) => {
      let budget = MAX_CONTENT_CHARS;
      let truncated = false;
      const parts: string[] = [];
      for (const r of rows) {
        const text = pick(r);
        if (!text) continue;
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const t = text.slice(0, budget);
        if (t.length < text.length) truncated = true;
        parts.push(t);
        budget -= t.length;
      }
      return { content: parts.join('\n'), truncated };
    };
    const shown = contentOf((r) => r.text);
    const docTsv = (content: string) => sql`setweight(to_tsvector(${cfg}, dms_fold(${[doc.name, ...doc.tags].join(' ')})), 'A')
      || setweight(to_tsvector(${cfg}, dms_fold(${wordsOnly(doc.name)})), 'A')
      || setweight(to_tsvector(${cfg}, dms_fold(${doc.fieldText})), 'B')
      || setweight(to_tsvector(${cfg}, dms_fold(${content})), 'C')`;
    const origContent = redacted ? contentOf((r) => r.orig ?? r.text).content : null;
    const values = {
      folder_id: doc.folderId,
      folder_path: doc.folderPath,
      acl_id: doc.aclId,
      status: doc.status as never,
      created_by: doc.createdBy,
      template_id: doc.templateId,
      name: doc.name,
      tags: doc.tags,
      fields: JSON.stringify(doc.fields),
      meta_text: metaText,
      tsv: docTsv(shown.content) as never,
      redacted,
      orig_tsv: (origContent === null ? null : docTsv(origContent)) as never,
      version_id: doc.versionId,
      version_no: doc.versionNo,
      mime: doc.mime,
      page_count: doc.pageCount,
      content_chars: shown.content.length,
      content_truncated: shown.truncated,
      doc_created_at: doc.createdAt,
      doc_updated_at: doc.updatedAt,
      indexed_at: sql<Date>`now()` as never,
      ...(pages ? { text_version_id: pages.versionId } : {}),
    };
    await trx
      .insertInto('search_document')
      .values({ tenant_id: sql<string>`app_current_tenant()`, id: doc.documentId, ...values, text_version_id: pages?.versionId ?? null })
      .onConflict((oc) => oc.columns(['tenant_id', 'id']).doUpdateSet(values))
      .execute();
    if (pages && rows.length) {
      await trx
        .insertInto('search_page')
        .values(
          rows.map((r) => ({
            tenant_id: sql<string>`app_current_tenant()`,
            id: sql<string>`gen_random_uuid()`,
            document_id: doc.documentId,
            version_id: pages.versionId,
            page_no: r.pageNo,
            text: r.text.slice(0, MAX_PAGE_CHARS),
            tsv: sql`to_tsvector(${cfg}, dms_fold(${r.text.slice(0, MAX_PAGE_CHARS)}))` as never,
            orig_text: r.orig === null ? null : r.orig.slice(0, MAX_PAGE_CHARS),
            orig_tsv: (r.orig === null ? null : sql`to_tsvector(${cfg}, dms_fold(${r.orig.slice(0, MAX_PAGE_CHARS)}))`) as never,
          })),
        )
        .execute();
    }
  }

  async remove(trx: Tx, documentId: string): Promise<void> {
    await trx.deleteFrom('search_document').where('id', '=', documentId).execute();
  }

  async updatePlacement(trx: Tx, rows: SearchPlacement[]): Promise<void> {
    if (!rows.length) return;
    await sql`
      update search_document sd
         set folder_id = r.folder_id, folder_path = r.folder_path::ltree, acl_id = r.acl_id, status = r.status::doc_status, indexed_at = now()
        from unnest(${sql.val(rows.map((r) => r.documentId))}::uuid[], ${sql.val(rows.map((r) => r.folderId))}::uuid[],
                    ${sql.val(rows.map((r) => r.folderPath))}::text[], ${sql.val(rows.map((r) => r.aclId))}::uuid[],
                    ${sql.val(rows.map((r) => r.status))}::text[]) as r(id, folder_id, folder_path, acl_id, status)
       where sd.id = r.id`.execute(trx);
  }

  async indexedTextVersion(trx: Tx, documentId: string): Promise<string | null | undefined> {
    const r = await trx.selectFrom('search_document').select('text_version_id').where('id', '=', documentId).executeTakeFirst();
    return r ? r.text_version_id : undefined;
  }

  async listIds(trx: Tx, afterId: string | null, limit: number): Promise<string[]> {
    let q = trx.selectFrom('search_document').select('id').orderBy('id').limit(limit);
    if (afterId) q = q.where('id', '>', afterId);
    return (await q.execute()).map((r) => r.id);
  }
}
