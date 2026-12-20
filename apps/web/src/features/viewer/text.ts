import { getPageText, isApiError, pageTextQueryKey, type PageText } from '@dms/api-client';
import { findInDocument, indexPage, type Hit, type PageIndex } from '@dms/viewer-core';
import { useQueries, useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useContentView } from './redaction/RedactionContext';

type ContentView = ReturnType<typeof useContentView>;

/**
 * Stand-in for a page whose text cannot be had: PIPE answers 200 with `text: ""` for a page without text, and 404
 * only past the last page or for an unknown version (e.g. a page count that changed under us). Either way the page
 * is shown as empty rather than as an error.
 */
const emptyText = (pageNo: number): PageText => ({ pageNo, text: '', words: [], confidence: null, source: 'text_layer', truncated: false });

function pageTextQuery(documentId: string, versionNo: number, pageNo: number, view: ContentView, enabled = true): UseQueryOptions<PageText> {
  return {
    queryKey: pageTextQueryKey(documentId, versionNo, pageNo, view.contentKey),
    queryFn: async ({ signal }) => {
      try {
        return await getPageText(documentId, pageNo, { version: versionNo, variant: view.variant }, signal);
      } catch (e) {
        if (isApiError(e) && e.status === 404) return emptyText(pageNo);
        throw e;
      }
    },
    // A version's text never changes.
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: 1,
    enabled,
  };
}

/** `GET …/pages/{n}/text` for one page (word overlay, Text view section). */
export function usePageText(documentId: string, versionNo: number, pageNo: number, enabled: boolean) {
  return useQuery(pageTextQuery(documentId, versionNo, pageNo, useContentView(), enabled));
}

const indexCache = new WeakMap<PageText, PageIndex>();

/** Search index of a page (cached per response object). */
export function pageIndexOf(text: PageText): PageIndex {
  let idx = indexCache.get(text);
  if (!idx) {
    idx = indexPage({ pageNo: text.pageNo, text: text.text, words: text.words });
    indexCache.set(text, idx);
  }
  return idx;
}

export interface FindState {
  /** Hits over the whole document (page order); empty until every page's text is loaded. */
  hits: Hit[];
  /** Pages whose text has loaded, out of `pageCount`. */
  loaded: number;
  /** True while page texts are still loading for a non-empty query. */
  searching: boolean;
  /** True when some pages could not be loaded (the count may be short). */
  failed: boolean;
}

/**
 * Find in document: once there is a query, loads every page's text (cached, a version never changes) and returns
 * the hits in reading order. The count is only final when `searching` is false.
 */
export function useFindInDocument(documentId: string, versionNo: number, pageCount: number, query: string): FindState {
  const view = useContentView();
  const active = query.trim() !== '';
  const results = useQueries({
    queries: Array.from({ length: active ? pageCount : 0 }, (_, i) => pageTextQuery(documentId, versionNo, i + 1, view)),
  });
  const datas = results.map((r) => r.data);
  const loaded = datas.filter(Boolean).length;
  const failed = results.some((r) => r.isError);
  const done = active && results.every((r) => !r.isPending);
  // Recompute only when the set of loaded texts or the query changes (useQueries returns new arrays every render).
  const key = `${query}\u0000${loaded}\u0000${done}`;
  const hits = useMemo(
    () => (done ? findInDocument(datas.filter((d): d is PageText => !!d).map(pageIndexOf), query) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` captures datas/done/query
    [key],
  );
  return { hits, loaded, searching: active && !done, failed };
}
