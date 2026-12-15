import { http, HttpResponse, type HttpHandler } from 'msw';
import type { FieldValue, Group, Template } from '../generated/model';
import { RIGHT_PRESETS, type Right } from '../phase2/types';
import { parseQuery, type QueryTerm } from '../phase5/query';
import type {
  AdminFolder,
  CreateInvitation,
  CreateSavedSearch,
  SavedSearch,
  SavedSearchQuery,
  SearchFacet,
  SearchFilters,
  SearchHighlight,
  SearchHit,
  SearchResultPage,
  SearchSort,
  SearchSuggestion,
  UpdateSavedSearch,
} from '../phase5/types';
import { SEARCH_SORTS } from '../phase5/types';
import { problem } from './common';
import { MOCK_IDS, permissionsOf, toAdminUser, type MockUser } from './identity';
import { mockPageLines } from './pdf';
import { ctx, type Ctx } from './phase1';
import { toPrincipal } from './phase2';
import { aclSourceOf, contentRevision, effectiveEntries, newId, rightsFor, setAcl, type MockDoc, type MockSavedSearch, type MockWorld } from './world';

/**
 * Phase 5 mock routes, speaking the shapes the UI assumes (docs/planning/phase5-interfaces-ui.md): search with
 * the query language, ACL filtering, folder subtree scope, disjunctive facets and `<mark>` highlights with the hit
 * page (the text comes from the same generator as the page text layer, so the viewer's Find finds it), suggest,
 * saved searches (owner + shares, run with the caller's rights), invitations and the admin folder tree with take
 * ownership. Registered first; resolvers returning `undefined` fall through.
 */

const iso = () => new Date().toISOString();
const hasPermission = (c: Ctx, p: string) => permissionsOf(c.world.dir, c.me).includes(p);
const forbidden = (permission: string) =>
  problem(403, 'PERMISSION_REQUIRED', 'Permission required', `This needs the ${permission} permission.`, { permission });
const badRequest = (errors: Array<{ path: string; message: string }>) =>
  problem(400, 'VALIDATION_FAILED', 'The request is invalid', errors.map((e) => e.message).join('; '), { errors });

async function jsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ text matching */

const WORD_RE = /[\p{L}\p{N}]+/gu;
const words = (s: string) => s.toLowerCase().match(WORD_RE) ?? [];

function levenshtein(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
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

type TextTerm = Extract<QueryTerm, { kind: 'text' | 'phrase' }>;

/** Whether a (lower-cased) word matches one token of a term. */
function wordMatches(word: string, token: string, fuzzy: boolean): boolean {
  if (fuzzy) return levenshtein(word, token) <= (token.length > 5 ? 2 : 1);
  return word.startsWith(token);
}

/** Indices of the words of `ws` matched by the term (empty = no match). */
function matchWords(ws: string[], term: TextTerm): number[] {
  const tokens = words(term.value);
  if (!tokens.length) return [];
  const fuzzy = term.kind === 'text' && term.fuzzy;
  if (tokens.length === 1) {
    return ws.flatMap((w, i) => (wordMatches(w, tokens[0]!, fuzzy) ? [i] : []));
  }
  // Several tokens (a phrase, or "INV-4471"): consecutive words; the last one may be a prefix.
  const hits: number[] = [];
  for (let i = 0; i + tokens.length <= ws.length; i++) {
    if (tokens.every((t, k) => (k === tokens.length - 1 ? ws[i + k]!.startsWith(t) : ws[i + k] === t))) {
      for (let k = 0; k < tokens.length; k++) hits.push(i + k);
    }
  }
  return hits;
}

/** The line with the matched words wrapped in `<mark>…</mark>` (`ts_headline` style). */
function markLine(line: string, terms: TextTerm[]): string | null {
  const spans: Array<{ start: number; end: number; w: string }> = [];
  for (const m of line.matchAll(WORD_RE)) spans.push({ start: m.index, end: m.index + m[0].length, w: m[0].toLowerCase() });
  const ws = spans.map((s) => s.w);
  const marked = new Set<number>();
  for (const t of terms) for (const i of matchWords(ws, t)) marked.add(i);
  if (!marked.size) return null;
  let out = '';
  let pos = 0;
  spans.forEach((s, i) => {
    if (!marked.has(i)) return;
    out += line.slice(pos, s.start) + '<mark>' + line.slice(s.start, s.end) + '</mark>';
    pos = s.end;
  });
  return (out + line.slice(pos)).trim();
}

/* ------------------------------------------------------------------ the index */

interface Indexed {
  md: MockDoc;
  name: string;
  folderPath: string;
  template: Template | null;
  values: Record<string, FieldValue>;
  tags: string[];
  /** Lines per page (pages the caller may read; empty without READ_CONTENT or for scans). */
  pages: string[][];
  /** Name, tags and field values (searchable metadata text). */
  metaText: string;
}

const isPdf = (mime: string | null | undefined, name: string) => mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf');

function fieldText(v: FieldValue): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map((x) => fieldText(x as FieldValue)).join(' ');
  if (typeof v === 'object' && 'amount' in v) return `${v.amount} ${v.currency ?? ''}`;
  return String(v);
}

function formatField(v: FieldValue): string {
  if (v && typeof v === 'object' && !Array.isArray(v) && 'amount' in v) {
    return `${new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(v.amount))} ${v.currency ?? ''}`.trim();
  }
  return fieldText(v);
}

function indexFor(c: Ctx): Indexed[] {
  const { world } = c;
  const out: Indexed[] = [];
  for (const md of world.documents.values()) {
    if (md.doc.status === 'trashed') continue;
    const rights = rightsFor(world, c.me, 'document', md.doc.id);
    if (!rights.includes('readMeta')) continue;
    const meta = world.metadata?.get(md.doc.id);
    const template = meta?.templateId ? (world.templates?.get(meta.templateId) ?? null) : null;
    const tags = (world.docTags?.get(md.doc.id) ?? []).map((id) => world.tags?.get(id)?.name).filter((n): n is string => !!n);
    const v = md.doc.currentVersion;
    const pages: string[][] = [];
    if (rights.includes('readContent') && v?.pageCount && isPdf(v.mime, md.doc.name)) {
      for (let n = 1; n <= v.pageCount; n++) pages.push(mockPageLines(md.doc.name, n, v.pageCount, contentRevision(md, v.versionNo)).map((l) => l.text));
    }
    const values = meta?.values ?? {};
    out.push({
      md,
      name: md.doc.name,
      folderPath: world.folders.get(md.doc.folderId)?.path ?? '',
      template,
      values,
      tags,
      pages,
      metaText: [md.doc.name, ...tags, ...Object.values(values).map(fieldText)].join(' '),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ query evaluation */

const toNumber = (s: string) => (s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : null);

function compareRange(value: string | number, t: Extract<QueryTerm, { kind: 'range' }>): boolean {
  const cmp = (a: string | number, b: string) => {
    const nb = toNumber(b);
    if (typeof a === 'number' && nb !== null) return a - nb;
    return String(a).localeCompare(b);
  };
  if (t.from !== null) {
    const d = cmp(value, t.from);
    if (t.fromInclusive ? d < 0 : d <= 0) return false;
  }
  if (t.to !== null) {
    const d = cmp(value, t.to);
    if (t.toInclusive ? d > 0 : d >= 0) return false;
  }
  return true;
}

/** The comparable value(s) of a built-in or template field. */
function fieldValues(d: Indexed, field: string): Array<string | number> {
  const f = field.toLowerCase();
  switch (f) {
    case 'name':
      return [d.name];
    case 'tag':
    case 'tags':
      return d.tags;
    case 'type':
    case 'template':
      return d.template ? [d.template.name, d.template.key] : [];
    case 'folder':
      return [d.folderPath];
    case 'author':
      return [d.md.doc.createdBy?.displayName ?? ''];
    case 'status':
      return [d.md.doc.status];
    case 'modified':
    case 'updated':
      return [d.md.doc.updatedAt.slice(0, 10)];
    case 'created':
      return [d.md.doc.createdAt.slice(0, 10)];
  }
  const v = d.values[field.replace(/^field\./, '')];
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'number' ? x : String(x)));
  if (typeof v === 'object' && 'amount' in v) return [Number(v.amount)];
  return [typeof v === 'number' ? v : String(v)];
}

function fieldTermMatches(d: Indexed, t: Extract<QueryTerm, { kind: 'field' | 'range' }>): boolean {
  const values = fieldValues(d, t.field);
  if (t.kind === 'range') return values.some((v) => compareRange(v, t));
  const want = t.value.toLowerCase();
  const f = t.field.toLowerCase();
  return values.some((v) => {
    if (typeof v === 'number') return toNumber(t.value) === v;
    const s = v.toLowerCase();
    // name and folder match a part; the others an exact (case-insensitive) value.
    return f === 'name' || f === 'folder' ? s.includes(want) : s === want;
  });
}

interface Evaluated {
  d: Indexed;
  score: number;
  highlights: SearchHighlight[];
}

function evaluate(d: Indexed, terms: QueryTerm[]): Evaluated | null {
  const text = terms.filter((t): t is TextTerm => t.kind === 'text' || t.kind === 'phrase');
  let score = 0;
  for (const t of terms) {
    if (t.kind === 'field' || t.kind === 'range') {
      if (!fieldTermMatches(d, t)) return null;
      score += 1;
    }
  }
  const metaWords = words(d.metaText);
  const nameWords = words(d.name);
  const pageWords = d.pages.map((lines) => words(lines.join(' ')));
  for (const t of text) {
    const inName = matchWords(nameWords, t).length > 0;
    const inMeta = inName || matchWords(metaWords, t).length > 0;
    const pageHits = pageWords.reduce((n, ws) => n + (matchWords(ws, t).length > 0 ? 1 : 0), 0);
    if (!inMeta && pageHits === 0) return null;
    score += (inName ? 3 : 0) + (inMeta ? 2 : 0) + Math.min(pageHits, 5);
  }
  // Highlights: the first matching line of up to three pages, then the name when nothing in the content matched.
  const highlights: SearchHighlight[] = [];
  if (text.length) {
    for (let p = 0; p < d.pages.length && highlights.length < 3; p++) {
      for (const line of d.pages[p]!) {
        const snippet = markLine(line, text);
        if (snippet) {
          highlights.push({ page: p + 1, snippet });
          break;
        }
      }
    }
    if (!highlights.length) {
      const snippet = markLine(d.name, text) ?? markLine([...d.tags, ...Object.values(d.values).map(fieldText)].join(' · '), text);
      if (snippet) highlights.push({ page: null, snippet });
    }
  }
  return { d, score: score || 1, highlights };
}

/* ------------------------------------------------------------------ facets */

const DAY = 24 * 3600_000;
const MODIFIED = [
  { value: '7d', label: 'Last 7 days', ms: 7 * DAY },
  { value: '30d', label: 'Last 30 days', ms: 30 * DAY },
  { value: '365d', label: 'Last 12 months', ms: 365 * DAY },
];

interface FacetDef {
  key: string;
  label: string;
  kind: 'multi' | 'single';
  /** The values of a document for this facet: [value, label]. */
  of: (d: Indexed) => Array<[string, string]>;
}

const FACETS: FacetDef[] = [
  { key: 'template', label: 'Document type', kind: 'multi', of: (d) => (d.template ? [[d.template.key, d.template.name]] : []) },
  { key: 'tags', label: 'Tags', kind: 'multi', of: (d) => d.tags.map((t) => [t, t]) },
  { key: 'author', label: 'Author', kind: 'multi', of: (d) => (d.md.doc.createdBy ? [[d.md.doc.createdBy.id, d.md.doc.createdBy.displayName]] : []) },
  {
    key: 'modified',
    label: 'Modified',
    kind: 'single',
    of: (d) => MODIFIED.filter((m) => Date.now() - Date.parse(d.md.doc.updatedAt) <= m.ms).map((m) => [m.value, m.label]),
  },
];

const facetMatches = (d: Indexed, def: FacetDef, selected: string[]) => !selected.length || def.of(d).some(([v]) => selected.includes(v));

function buildFacets(base: Evaluated[], filters: SearchFilters): SearchFacet[] {
  return FACETS.map((def) => {
    // Disjunctive counts: every other facet's filter applies, not this one's.
    const pool = base.filter((e) => FACETS.every((o) => o === def || facetMatches(e.d, o, filters[o.key] ?? [])));
    const counts = new Map<string, { label: string; count: number }>();
    for (const e of pool) for (const [v, label] of def.of(e.d)) counts.set(v, { label, count: (counts.get(v)?.count ?? 0) + 1 });
    const selected = filters[def.key] ?? [];
    for (const v of selected) if (!counts.has(v)) counts.set(v, { label: def.key === 'modified' ? (MODIFIED.find((m) => m.value === v)?.label ?? v) : v, count: 0 });
    let values = [...counts.entries()].map(([value, { label, count }]) => ({ value, label, count, selected: selected.includes(value) }));
    if (def.key === 'modified') values = MODIFIED.flatMap((m) => values.filter((x) => x.value === m.value));
    else values.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return { key: def.key, label: def.label, kind: def.kind, values };
  }).filter((f) => f.values.length > 0);
}

/* ------------------------------------------------------------------ search */

interface ParsedRequest {
  q: string;
  folderId: string | null;
  filters: SearchFilters;
  sort: SearchSort;
  cursor: number;
  limit: number;
}

function fromUrl(url: URL): ParsedRequest {
  const filters: SearchFilters = {};
  for (const [k, v] of url.searchParams) if (k.startsWith('f.') && v) (filters[k.slice(2)] ??= []).push(v);
  const sort = url.searchParams.get('sort') as SearchSort | null;
  return {
    q: url.searchParams.get('q') ?? '',
    folderId: url.searchParams.get('folderId'),
    filters,
    sort: sort && SEARCH_SORTS.includes(sort) ? sort : 'relevance',
    cursor: Number(url.searchParams.get('cursor') ?? 0) || 0,
    limit: Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20) || 20, 1), 100),
  };
}

function runSearch(c: Ctx, req: ParsedRequest): SearchResultPage | Response {
  const terms = parseQuery(req.q);
  let scopePath: string | null = null;
  if (req.folderId) {
    const folder = c.world.folders.get(req.folderId);
    if (!folder || !rightsFor(c.world, c.me, 'folder', folder.id).includes('readMeta')) return problem(404, 'NOT_FOUND', 'Folder not found');
    scopePath = folder.path;
  }
  const inScope = (d: Indexed) => !scopePath || scopePath === '/' || d.folderPath === scopePath || d.folderPath.startsWith(`${scopePath}/`);
  const base = indexFor(c)
    .filter(inScope)
    .map((d) => evaluate(d, terms))
    .filter((e): e is Evaluated => e !== null);
  const facets = buildFacets(base, req.filters);
  const matching = base.filter((e) => FACETS.every((def) => facetMatches(e.d, def, req.filters[def.key] ?? [])));
  const sorted = [...matching].sort((a, b) => {
    if (req.sort === 'name') return a.d.name.localeCompare(b.d.name);
    if (req.sort === 'modified') return b.d.md.doc.updatedAt.localeCompare(a.d.md.doc.updatedAt);
    return b.score - a.score || b.d.md.doc.updatedAt.localeCompare(a.d.md.doc.updatedAt);
  });
  const items: SearchHit[] = sorted.slice(req.cursor, req.cursor + req.limit).map(({ d, score, highlights }) => ({
    id: d.md.doc.id,
    name: d.name,
    folderId: d.md.doc.folderId,
    folderPath: d.folderPath,
    mime: d.md.doc.currentVersion?.mime ?? null,
    pageCount: d.md.doc.currentVersion?.pageCount ?? null,
    status: d.md.doc.status,
    template: d.template ? { id: d.template.id, key: d.template.key, name: d.template.name, status: d.template.status } : null,
    tags: d.tags,
    fields: (d.template?.fields ?? [])
      .filter((f) => !f.retired && d.values[f.key] !== null && d.values[f.key] !== undefined)
      .slice(0, 3)
      .map((f) => ({ key: f.key, label: f.label, value: formatField(d.values[f.key]!) })),
    updatedAt: d.md.doc.updatedAt,
    score,
    highlights,
  }));
  const next = req.cursor + req.limit < sorted.length ? String(req.cursor + req.limit) : null;
  return { items, nextCursor: next, totalEstimate: sorted.length, facets };
}

/* ------------------------------------------------------------------ saved searches */

const savedOf = (w: MockWorld): Map<string, MockSavedSearch> => (w.savedSearches ??= new Map());

function canSee(s: MockSavedSearch, me: MockUser): boolean {
  return s.ownerId === me.user.id || s.sharedWith.some((x) => (x.type === 'user' ? x.id === me.user.id : me.groups.includes(x.id)));
}

function savedBody(c: Ctx, s: MockSavedSearch): SavedSearch {
  const { dir } = c.world;
  const owner = dir.users.find((u) => u.user.id === s.ownerId)?.user ?? { id: s.ownerId, displayName: 'Unknown user', email: null };
  return {
    id: s.id,
    name: s.name,
    query: s.query,
    owner,
    sharedWith: s.sharedWith.map((x) => ({
      ...x,
      displayName: x.type === 'user' ? (dir.users.find((u) => u.user.id === x.id)?.user.displayName ?? 'Unknown user') : (dir.groups.find((g) => g.id === x.id)?.name ?? 'Unknown group'),
    })),
    mine: s.ownerId === c.user.id,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function checkShares(c: Ctx, shares: unknown): Array<{ type: 'user' | 'group'; id: string }> | Response {
  if (shares === undefined) return [];
  if (!Array.isArray(shares)) return badRequest([{ path: 'sharedWith', message: 'sharedWith must be an array' }]);
  const out: Array<{ type: 'user' | 'group'; id: string }> = [];
  for (const [i, s] of shares.entries()) {
    const x = s as { type?: string; id?: string };
    const ok =
      (x.type === 'user' && c.world.dir.users.some((u) => u.user.id === x.id)) || (x.type === 'group' && c.world.dir.groups.some((g) => g.id === x.id));
    if (!ok || !x.id) return badRequest([{ path: `sharedWith.${i}`, message: 'Share with an existing user or group' }]);
    if (!out.some((o) => o.type === x.type && o.id === x.id)) out.push({ type: x.type as 'user' | 'group', id: x.id });
  }
  return out;
}

function checkQuery(q: unknown): SavedSearchQuery | Response {
  const x = q as Partial<SavedSearchQuery> | null;
  if (!x || typeof x.q !== 'string') return badRequest([{ path: 'query.q', message: 'query.q is required' }]);
  return {
    q: x.q,
    folderId: x.folderId ?? null,
    filters: x.filters && typeof x.filters === 'object' ? x.filters : {},
    sort: x.sort && SEARCH_SORTS.includes(x.sort) ? x.sort : 'relevance',
  };
}

const nameTaken = (c: Ctx, name: string, except?: string) =>
  [...savedOf(c.world).values()].some((s) => s.ownerId === c.user.id && s.id !== except && s.name.toLowerCase() === name.toLowerCase());

/* ------------------------------------------------------------------ admin folders */

function folderOrder(world: MockWorld): string[] {
  const out: string[] = [];
  const walk = (id: string) => {
    out.push(id);
    const node = world.folders.get(id);
    const kids = (node?.children ?? [])
      .filter((ch) => ch.kind === 'folder' && world.folders.has(ch.id))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const k of kids) walk(k.id);
  };
  walk(world.tenant.rootId);
  return out;
}

function adminFolder(c: Ctx, id: string, depth: number): AdminFolder {
  const { world } = c;
  const node = world.folders.get(id)!;
  const source = aclSourceOf(world, 'folder', id);
  const inherited = source !== id;
  const from = inherited && source ? world.folders.get(source) : undefined;
  return {
    id,
    parentId: node.parentId,
    name: node.name,
    path: node.path,
    depth,
    inherited,
    inheritedFrom: from ? { id: from.id, path: from.path } : null,
    entries: effectiveEntries(world, 'folder', id).map((e) => ({ principal: toPrincipal(world, e.type, e.id), rights: e.rights })),
    callerRights: rightsFor(world, c.me, 'folder', id),
  };
}

function depthOf(world: MockWorld, id: string): number {
  let d = 0;
  for (let p = world.folders.get(id)?.parentId; p; p = world.folders.get(p)?.parentId) d++;
  return d;
}

/* ------------------------------------------------------------------ handlers */

export const phase5Handlers: HttpHandler[] = [
  http.get('*/api/v1/search', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const res = runSearch(c, fromUrl(new URL(request.url)));
    return res instanceof Response ? res : HttpResponse.json(res);
  }),

  http.post('*/api/v1/search', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = (await jsonBody<{ q?: string; folderId?: string | null; filters?: SearchFilters; sort?: SearchSort; cursor?: string; limit?: number }>(request)) ?? {};
    const res = runSearch(c, {
      q: body.q ?? '',
      folderId: body.folderId ?? null,
      filters: body.filters ?? {},
      sort: body.sort && SEARCH_SORTS.includes(body.sort) ? body.sort : 'relevance',
      cursor: Number(body.cursor ?? 0) || 0,
      limit: Math.min(Math.max(body.limit ?? 20, 1), 100),
    });
    return res instanceof Response ? res : HttpResponse.json(res);
  }),

  http.get('*/api/v1/search/suggest', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 8) || 8, 1), 20);
    if (!q) return HttpResponse.json({ items: [] });
    const index = indexFor(c);
    const items: SearchSuggestion[] = [];
    const seen = new Set<string>();
    const query = (text: string, detail: string) => {
      if (seen.has(text)) return;
      seen.add(text);
      items.push({ kind: 'query', text, detail, documentId: null });
    };
    // Words of names and contents that start with q ("acme" → "acme"), then tags and vendors.
    const vocabulary = new Map<string, number>();
    for (const d of index) for (const w of words([d.metaText, ...d.pages.slice(0, 2).flat()].join(' '))) if (w.startsWith(q) && w.length > 2) vocabulary.set(w, (vocabulary.get(w) ?? 0) + 1);
    for (const [w] of [...vocabulary.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) query(w, 'Full text');
    for (const t of new Set(index.flatMap((d) => d.tags))) if (t.toLowerCase().startsWith(q)) query(`tag:${t}`, 'Tag');
    for (const v of new Set(index.map((d) => d.values.vendor).filter((v): v is string => typeof v === 'string')))
      if (v.toLowerCase().includes(q)) query(`vendor:"${v}"`, 'Vendor');
    const docs = index.filter((d) => d.name.toLowerCase().includes(q)).slice(0, 5);
    for (const d of docs) items.push({ kind: 'document', text: d.name, detail: d.folderPath, documentId: d.md.doc.id });
    return HttpResponse.json({ items: items.slice(0, limit) });
  }),

  /* -------------------------------------------------------------- saved searches */
  http.get('*/api/v1/saved-searches', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const items = [...savedOf(c.world).values()]
      .filter((s) => canSee(s, c.me))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => savedBody(c, s));
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.get('*/api/v1/saved-searches/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const s = savedOf(c.world).get(String(params.id));
    if (!s || !canSee(s, c.me)) return problem(404, 'NOT_FOUND', 'Saved search not found');
    return HttpResponse.json(savedBody(c, s));
  }),

  http.post('*/api/v1/saved-searches', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = await jsonBody<CreateSavedSearch>(request);
    const name = body?.name?.trim() ?? '';
    if (!name || name.length > 200) return badRequest([{ path: 'name', message: 'Name is required (at most 200 characters)' }]);
    const query = checkQuery(body?.query);
    if (query instanceof Response) return query;
    const shares = checkShares(c, body?.sharedWith);
    if (shares instanceof Response) return shares;
    if (nameTaken(c, name)) return problem(409, 'NAME_CONFLICT', 'Name already used', `You already have a saved search named “${name}”.`);
    const at = iso();
    const s: MockSavedSearch = { id: newId(c.world), name, query, ownerId: c.user.id, sharedWith: shares, createdAt: at, updatedAt: at };
    savedOf(c.world).set(s.id, s);
    return HttpResponse.json(savedBody(c, s), { status: 201, headers: { Location: `/api/v1/saved-searches/${s.id}` } });
  }),

  http.patch('*/api/v1/saved-searches/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const s = savedOf(c.world).get(String(params.id));
    if (!s || !canSee(s, c.me)) return problem(404, 'NOT_FOUND', 'Saved search not found');
    if (s.ownerId !== c.user.id) return problem(403, 'FORBIDDEN', 'Only the owner can change a saved search');
    const body = (await jsonBody<UpdateSavedSearch>(request)) ?? {};
    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name || name.length > 200) return badRequest([{ path: 'name', message: 'Name is required (at most 200 characters)' }]);
      if (nameTaken(c, name, s.id)) return problem(409, 'NAME_CONFLICT', 'Name already used', `You already have a saved search named “${name}”.`);
      s.name = name;
    }
    if (body.sharedWith !== undefined) {
      const shares = checkShares(c, body.sharedWith);
      if (shares instanceof Response) return shares;
      s.sharedWith = shares;
    }
    s.updatedAt = iso();
    return HttpResponse.json(savedBody(c, s));
  }),

  http.delete('*/api/v1/saved-searches/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const s = savedOf(c.world).get(String(params.id));
    if (!s || !canSee(s, c.me)) return problem(404, 'NOT_FOUND', 'Saved search not found');
    if (s.ownerId !== c.user.id) return problem(403, 'FORBIDDEN', 'Only the owner can delete a saved search');
    savedOf(c.world).delete(s.id);
    return new HttpResponse(null, { status: 204 });
  }),

  /* -------------------------------------------------------------- invitations, groups */
  http.post('*/api/v1/users/invitations', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const body = await jsonBody<Partial<CreateInvitation>>(request);
    const email = body?.email?.trim().toLowerCase() ?? '';
    const displayName = body?.displayName?.trim() ?? '';
    const errors: Array<{ path: string; message: string }> = [];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push({ path: 'email', message: 'Enter a valid email address' });
    if (!displayName) errors.push({ path: 'displayName', message: 'Display name is required' });
    const { dir } = c.world;
    for (const id of body?.roleIds ?? []) if (!dir.roles.some((r) => r.id === id)) errors.push({ path: 'roleIds', message: `Unknown role ${id}` });
    for (const id of body?.groupIds ?? []) if (!dir.groups.some((g) => g.id === id)) errors.push({ path: 'groupIds', message: `Unknown group ${id}` });
    if (errors.length) return badRequest(errors);
    if (dir.users.some((u) => (u.user.email ?? '').toLowerCase() === email)) {
      return problem(409, 'USER_EXISTS', 'User already exists', `A user with the email ${email} already exists.`, { field: 'email' });
    }
    const u: MockUser = {
      user: { id: newId(c.world), displayName, email },
      username: email.split('@')[0]!,
      groups: [...new Set(body?.groupIds ?? [])],
      roles: [...new Set(body?.roleIds ?? [])],
      status: 'invited',
      lastLoginAt: null,
    };
    dir.users.push(u);
    return HttpResponse.json(toAdminUser(dir, u), { status: 201, headers: { Location: `/api/v1/users/${u.user.id}` } });
  }),

  http.get('*/api/v1/groups', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const items: Group[] = c.world.dir.groups.map((g) => ({
      id: g.id,
      name: g.name,
      description: null,
      externalId: null,
      source: 'idp',
      memberCount: c.world.dir.users.filter((u) => u.groups.includes(g.id)).length,
      rowVersion: 1,
      createdAt: '2026-11-01T08:00:00.000Z',
    }));
    return HttpResponse.json({ items, nextCursor: null });
  }),

  /* -------------------------------------------------------------- admin folders */
  http.get('*/api/v1/admin/folders', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.acls')) return forbidden('admin.acls');
    const items = folderOrder(c.world).map((id) => adminFolder(c, id, depthOf(c.world, id)));
    return HttpResponse.json({ items });
  }),

  http.post('*/api/v1/admin/folders/:id/take-ownership', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.acls')) return forbidden('admin.acls');
    const id = String(params.id);
    if (!c.world.folders.has(id)) return problem(404, 'NOT_FOUND', 'Folder not found');
    const body = await jsonBody<{ reason?: string }>(request);
    const reason = body?.reason?.trim() ?? '';
    if (!reason) return badRequest([{ path: 'reason', message: 'A reason is required' }]);
    const adminRole = c.world.dir.roles.find((r) => r.key === 'admin')?.id ?? MOCK_IDS.roleAdmin;
    // Copy-on-break when inherited, then the Administrator role gets Owner.
    const entries = effectiveEntries(c.world, 'folder', id).map((e) => ({ ...e, rights: [...e.rights] }));
    const owner: Right[] = [...RIGHT_PRESETS.owner];
    const existing = entries.find((e) => e.type === 'role' && e.id === adminRole);
    if (existing) existing.rights = owner;
    else entries.push({ type: 'role', id: adminRole, rights: owner });
    setAcl(c.world, id, entries);
    (c.world.adminAudit ??= []).unshift({
      id: newId(c.world),
      at: iso(),
      action: 'folder.ownership_taken',
      actor: c.user,
      resourceId: id,
      details: { reason, severity: 'high' },
    });
    return HttpResponse.json(adminFolder(c, id, depthOf(c.world, id)));
  }),
];
