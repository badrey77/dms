/**
 * Phase 5 adapters between the API's wire shapes (generated from `openapi.json`, CORE T5.04–T5.08) and the view
 * shapes the web app works with (`./types`): facet filters keyed like the URL (`f.template`, `f.tags`, `f.author`,
 * `f.modified`, `f.status`, `f.field.<key>`), facets as an ordered list, plain-text snippets with `<mark>` markers,
 * suggestions as "document" or "query", and the admin folder tree relative to the tenant root.
 * The mocks speak the wire shapes too, so the mock e2e runs exercise these adapters.
 */
import type {
  AdminFolder as WireAdminFolder,
  AdminFolderTree,
  FacetValue,
  ModifiedBucket,
  SavedSearch as WireSavedSearch,
  SavedSearchQuery as WireSavedSearchQuery,
  SearchFacets as WireSearchFacets,
  SearchFilters as WireSearchFilters,
  SearchFiltersStatusItem,
  SearchResponse,
  SearchSort,
  SearchSuggestions,
} from '../generated/model';
import type { Right } from '../phase2/types';
import type {
  AdminFolderRow,
  FacetFilters,
  SavedSearchItem,
  SavedSearchState,
  SearchFacet,
  SearchResultPage,
  SearchSortOption,
  SearchState,
  SearchSuggestionList,
} from './types';

/* ------------------------------------------------------------------ filters and sort */

const FIELD_PREFIX = 'field.';

/** URL facet filters → the API's `filters`. Unknown keys are dropped. */
export function toWireFilters(filters: FacetFilters | undefined): WireSearchFilters {
  const out: WireSearchFilters = {};
  for (const [key, raw] of Object.entries(filters ?? {})) {
    const values = raw.filter(Boolean);
    if (!values.length) continue;
    if (key === 'template') out.template = values;
    else if (key === 'tags') out.tag = values;
    else if (key === 'author') out.author = values;
    else if (key === 'status') out.status = values as SearchFiltersStatusItem[];
    else if (key === 'modified') out.modified = values[0] as ModifiedBucket;
    else if (key.startsWith(FIELD_PREFIX)) (out.fields ??= {})[key.slice(FIELD_PREFIX.length)] = values;
  }
  return out;
}

/** The API's `filters` → URL facet filters. */
export function fromWireFilters(filters: WireSearchFilters | undefined): FacetFilters {
  const out: FacetFilters = {};
  if (!filters) return out;
  if (filters.template?.length) out.template = [...filters.template];
  if (filters.tag?.length) out.tags = [...filters.tag];
  if (filters.author?.length) out.author = [...filters.author];
  if (filters.status?.length) out.status = [...filters.status];
  if (filters.modified) out.modified = [filters.modified];
  for (const [k, v] of Object.entries(filters.fields ?? {})) if (v.length) out[`${FIELD_PREFIX}${k}`] = [...v];
  return out;
}

/** UI sort → API sort (`modified` = newest first). `relevance` is left out: the API picks it when there is text. */
export function toWireSort(sort: SearchSortOption | undefined): SearchSort | undefined {
  if (sort === 'modified') return '-modified';
  if (sort === 'name') return 'name';
  return undefined;
}

export function fromWireSort(sort: SearchSort | undefined): SearchSortOption {
  if (sort === '-modified' || sort === 'modified') return 'modified';
  if (sort === 'name' || sort === '-name') return 'name';
  return 'relevance';
}

/**
 * `GET /search` query parameters, or null when the request needs `POST /search` (template field filters, or a
 * value containing a comma, which the GET lists cannot carry).
 */
export function searchQueryParams(req: SearchState): URLSearchParams | null {
  const f = toWireFilters(req.filters);
  const lists = [f.template, f.tag, f.author, f.status].filter((x): x is string[] => !!x);
  if (f.fields || lists.some((l) => l.some((v) => v.includes(',')))) return null;
  const p = new URLSearchParams();
  if (req.q) p.set('q', req.q);
  if (req.folderId) p.set('folderId', req.folderId);
  if (f.template) p.set('template', f.template.join(','));
  if (f.tag) p.set('tag', f.tag.join(','));
  if (f.author) p.set('author', f.author.join(','));
  if (f.status) p.set('status', f.status.join(','));
  if (f.modified) p.set('modified', f.modified);
  const sort = toWireSort(req.sort);
  if (sort) p.set('sort', sort);
  if (req.cursor) p.set('cursor', req.cursor);
  p.set('limit', String(req.limit ?? 20));
  return p;
}

/** `POST /search` body for the same request. */
export function searchBody(req: SearchState) {
  const sort = toWireSort(req.sort);
  return {
    ...(req.q ? { q: req.q } : {}),
    ...(req.folderId ? { folderId: req.folderId } : {}),
    filters: toWireFilters(req.filters),
    ...(sort ? { sort } : {}),
    ...(req.cursor ? { cursor: req.cursor } : {}),
    limit: req.limit ?? 20,
  };
}

/* ------------------------------------------------------------------ results */

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'" };

/**
 * API snippets are HTML-escaped with `<mark>…</mark>` as the only markup. The UI renders text nodes only (it splits
 * on the two literal markers), so the entities are decoded back to text; a literal "<mark>" in a document's text
 * stays escaped until here and is then indistinguishable, which only changes the highlighting of that snippet.
 */
export function snippetText(html: string): string {
  return html.replace(/&(?:amp|lt|gt|quot|#39|#x27);/g, (m) => ENTITIES[m] ?? m);
}

const moneyFormat = new Intl.NumberFormat('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A field value as shown under a hit. */
export function formatFieldValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(formatFieldValue).filter(Boolean).join(', ');
  if (typeof v === 'object' && 'amount' in v) {
    const m = v as { amount: unknown; currency?: unknown };
    return `${moneyFormat.format(Number(m.amount))} ${typeof m.currency === 'string' ? m.currency : ''}`.trim();
  }
  return String(v);
}

const FACET_GROUPS: Array<{ key: string; wire: Exclude<keyof WireSearchFacets, 'fields'>; label: string; kind: 'multi' | 'single' }> = [
  { key: 'template', wire: 'template', label: 'Document type', kind: 'multi' },
  { key: 'tags', wire: 'tag', label: 'Tags', kind: 'multi' },
  { key: 'author', wire: 'author', label: 'Author', kind: 'multi' },
  { key: 'modified', wire: 'modified', label: 'Modified', kind: 'single' },
  { key: 'status', wire: 'status', label: 'Status', kind: 'multi' },
];

function facetOf(key: string, label: string, kind: 'multi' | 'single', values: FacetValue[], selected: string[]): SearchFacet | null {
  const list = values.map((v) => ({ value: v.value, label: v.label, count: v.count, selected: selected.includes(v.value) }));
  // Selected values stay listed (count 0) so they can be unticked.
  for (const v of selected) if (!list.some((x) => x.value === v)) list.push({ value: v, label: v, count: 0, selected: true });
  const visible = list.filter((v) => v.count > 0 || v.selected);
  return visible.length ? { key, label, kind, values: visible } : null;
}

/** The API's facets object → the ordered facet groups the panel renders (empty groups left out). */
export function toFacetList(facets: WireSearchFacets | null, filters: FacetFilters | undefined): SearchFacet[] {
  if (!facets) return [];
  const sel = filters ?? {};
  const out: SearchFacet[] = [];
  for (const g of FACET_GROUPS) {
    const f = facetOf(g.key, g.label, g.kind, facets[g.wire] ?? [], sel[g.key] ?? []);
    if (f) out.push(f);
  }
  for (const field of facets.fields ?? []) {
    const key = `${FIELD_PREFIX}${field.key}`;
    const f = facetOf(key, field.label, 'multi', field.values, sel[key] ?? []);
    if (f) out.push(f);
  }
  return out;
}

/** `SearchResponse` → the page S10 renders. */
export function toSearchPage(res: SearchResponse, filters: FacetFilters | undefined): SearchResultPage {
  return {
    items: res.items.map(({ document: d, score, hitPage, highlights }) => {
      const hs = highlights.map((h) => ({ page: h.page ?? null, snippet: snippetText(h.snippet) }));
      // Content highlights first, the best page leading, so "open the hit" lands on it.
      const rank = (page: number | null) => (page === null ? 2 : page === hitPage ? 0 : 1);
      hs.sort((a, b) => rank(a.page) - rank(b.page));
      return {
        id: d.id,
        name: d.name,
        folderId: d.folderId,
        folderPath: d.folderPath,
        mime: d.mime ?? null,
        pageCount: d.pageCount ?? null,
        status: d.status ?? 'ready',
        template: d.template ?? null,
        tags: d.tags,
        fields: d.fields
          .map((f) => ({ key: f.key, label: f.label, value: formatFieldValue(f.value) }))
          .filter((f) => f.value !== '')
          .slice(0, 3),
        updatedAt: d.updatedAt,
        legalHold: d.legalHold ?? false,
        holds: d.holds ?? [],
        isRecord: d.isRecord ?? false,
        score,
        highlights: hs,
      };
    }),
    nextCursor: res.nextCursor ?? null,
    totalEstimate: res.totalEstimate,
    facets: toFacetList(res.facets ?? null, filters),
  };
}

/** Suggestions: documents open, everything else (tags, field keys, field values) is a query to run. */
export function toSuggestionList(res: SearchSuggestions): SearchSuggestionList {
  return {
    items: res.items.map((s) =>
      s.kind === 'document'
        ? { kind: 'document' as const, text: s.label, detail: null, documentId: s.documentId ?? null }
        : { kind: 'query' as const, text: s.insert, detail: s.label !== s.insert ? s.label : null, documentId: null },
    ),
  };
}

/* ------------------------------------------------------------------ saved searches */

export function toWireSavedQuery(q: SavedSearchState): WireSavedSearchQuery {
  const sort = toWireSort(q.sort);
  return {
    q: q.q,
    ...(q.folderId ? { folderId: q.folderId } : {}),
    filters: toWireFilters(q.filters),
    ...(sort ? { sort } : {}),
  };
}

export function fromWireSavedQuery(q: WireSavedSearchQuery): SavedSearchState {
  return { q: q.q ?? '', folderId: q.folderId ?? null, filters: fromWireFilters(q.filters), sort: fromWireSort(q.sort) };
}

export function toSavedSearchItem(s: WireSavedSearch): SavedSearchItem {
  return {
    id: s.id,
    name: s.name,
    query: fromWireSavedQuery(s.query),
    owner: s.owner,
    sharedWith: s.sharedWith
      .filter((p): p is typeof p & { type: 'user' | 'group'; id: string } => (p.type === 'user' || p.type === 'group') && !!p.id)
      .map((p) => ({ type: p.type, id: p.id, displayName: p.displayName })),
    mine: s.mine,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export const toWireShares = (shares: Array<{ type: 'user' | 'group'; id: string }> | undefined) =>
  shares?.map((s) => ({ principalType: s.type, principalId: s.id }));

/* ------------------------------------------------------------------ admin folders */

/**
 * `AdminFolderTree` → rows in tree order (depth-first, children by name), with paths relative to the tenant root
 * (`/` for the root, `/HR/Private` below it), depth 0 for the root and the folder an inherited ACL comes from.
 */
export function toAdminFolderRows(tree: AdminFolderTree): AdminFolderRow[] {
  const items = tree.items;
  const byId = new Map(items.map((f) => [f.id, f]));
  const kids = new Map<string | null, WireAdminFolder[]>();
  for (const f of items) {
    const parent = f.parentId && byId.has(f.parentId) ? f.parentId : null;
    kids.set(parent, [...(kids.get(parent) ?? []), f]);
  }
  const relPath = (f: WireAdminFolder) => {
    const segs = f.path.split('/').filter(Boolean);
    return segs.length <= 1 ? '/' : `/${segs.slice(1).join('/')}`;
  };
  const source = (f: WireAdminFolder): WireAdminFolder | null => {
    let cur: WireAdminFolder | undefined = f;
    while (cur?.inherited && cur.parentId) cur = byId.get(cur.parentId);
    return cur && cur !== f ? cur : null;
  };
  const out: AdminFolderRow[] = [];
  const walk = (parent: string | null, depth: number) => {
    const list = [...(kids.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const f of list) {
      const from = f.inherited ? source(f) : null;
      out.push({
        id: f.id,
        parentId: f.parentId ?? null,
        name: f.name,
        path: relPath(f),
        depth,
        inherited: f.inherited,
        inheritedFrom: from ? { id: from.id, path: relPath(from) } : null,
        entries: f.entries.map((e) => ({ principal: e.principal, rights: e.rights as Right[] })),
        callerRights: f.callerRights as Right[],
      });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
