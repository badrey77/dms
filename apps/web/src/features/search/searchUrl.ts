import { SEARCH_SORTS, type SavedSearchState, type FacetFilters, type SearchSortOption } from '@dms/api-client';

/**
 * S10's whole state lives in the URL (UI plan §1.2, §3.3): `/search?q=&folder=&f.<key>=<value>…&sort=&preview=`.
 * Back / forward and shared links restore the same search.
 */
export interface SearchUrlState {
  q: string;
  folderId: string | null;
  filters: FacetFilters;
  sort: SearchSortOption;
  /** Document shown in the preview pane. */
  preview: string | null;
}

export function readSearchUrl(params: URLSearchParams): SearchUrlState {
  const filters: FacetFilters = {};
  for (const [k, v] of params) if (k.startsWith('f.') && v) (filters[k.slice(2)] ??= []).push(v);
  const sort = params.get('sort') as SearchSortOption | null;
  return {
    q: params.get('q') ?? '',
    folderId: params.get('folder') || null,
    filters,
    sort: sort && SEARCH_SORTS.includes(sort) ? sort : 'relevance',
    preview: params.get('preview') || null,
  };
}

export function searchUrlParams(state: Partial<SearchUrlState>): URLSearchParams {
  const p = new URLSearchParams();
  if (state.q) p.set('q', state.q);
  if (state.folderId) p.set('folder', state.folderId);
  for (const [key, values] of Object.entries(state.filters ?? {})) for (const v of values) p.append(`f.${key}`, v);
  if (state.sort && state.sort !== 'relevance') p.set('sort', state.sort);
  if (state.preview) p.set('preview', state.preview);
  return p;
}

export function searchHref(state: Partial<SearchUrlState>): string {
  const s = searchUrlParams(state).toString();
  return `/search${s ? `?${s}` : ''}`;
}

/** The search a saved search stores (no preview). */
export const toSavedQuery = (s: SearchUrlState): SavedSearchState => ({ q: s.q, folderId: s.folderId, filters: s.filters, sort: s.sort });

export const hasFilters = (filters: FacetFilters) => Object.values(filters).some((v) => v.length > 0);
