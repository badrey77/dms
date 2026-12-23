import {
  firstMark,
  freeText,
  pageImageUrl,
  parseQuery,
  search,
  searchQueryKey,
  useGetFolder,
  type SearchResultItem,
  type SearchResultPage,
  type SearchSortOption,
} from '@dms/api-client';
import { Button, EmptyState, Icon, LinkButton, Option, Select, Spinner, StatusPill, cx } from '@dms/ui';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { RecordPills } from '../documents/status';
import { documentHref } from '../viewer/paths';
import { QueryInput } from './QueryInput';
import { SavedSearchDialog } from './SavedSearchDialog';
import { FacetPanel, ScopeDialog, Snippet } from './SearchParts';
import { hasFilters, readSearchUrl, searchUrlParams, toSavedQuery, type SearchUrlState } from './searchUrl';
import { intlLocale } from '../../app/i18n';

/** Where opening a hit goes: its first full-text hit page, with Find prefilled with the matched words. */
export function hitHref(hit: SearchResultItem, q: string): string {
  const h = hit.highlights.find((x) => x.page !== null);
  const find = (h && firstMark(h.snippet)) ?? (freeText(parseQuery(q)) || null);
  return documentHref(hit.id, { page: h?.page ?? null, find: h ? find : null });
}

function ScopeLabel({ folderId }: { folderId: string }) {
  const { t } = useTranslation();
  const folder = useGetFolder(folderId, { query: { staleTime: 60_000 } });
  if (!folder.data) return <span>{t('app.loading')}</span>;
  const names = [...(folder.data.ancestors ?? []).slice(1).map((a) => a.name), folder.data.name];
  return <span className="font-semibold text-ink">{folder.data.parentId ? names.join(' / ') : folder.data.name}</span>;
}

function ResultItem({ hit, q, isPreviewed, onPreview }: { hit: SearchResultItem; q: string; isPreviewed: boolean; onPreview: () => void }) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' });
  const pageHits = hit.highlights.filter((h) => h.page !== null);
  const other = hit.highlights.filter((h) => h.page === null);
  return (
    <li className={cx('flex flex-col gap-1.5 p-3 rounded-card border', isPreviewed ? 'border-ink bg-selected' : 'border-subtle bg-surface')} data-testid="search-result">
      <div className="flex items-start gap-2">
        <Icon name="document" className="mt-0.5 text-muted shrink-0" />
        <h3 className="m-0 text-base font-semibold min-w-0">
          <Link to={hitHref(hit, q)} className="text-ink underline-offset-2 hover:underline break-words">
            <bdi>{hit.name}</bdi>
          </Link>
        </h3>
        <RecordPills item={{ legalHold: hit.legalHold, holds: hit.holds, isRecord: hit.isRecord }} />
        {hit.template && (
          <StatusPill tone="primary" className="normal-case shrink-0">
            {hit.template.name}
          </StatusPill>
        )}
        <Button variant="ghost" className="ms-auto shrink-0" aria-pressed={isPreviewed} onPress={onPreview} aria-label={t('search.previewOf', { name: hit.name })}>
          {t('search.preview')}
        </Button>
      </div>
      <p className="m-0 text-xs text-muted">
        <bdi dir="ltr">{hit.folderPath || '/'}</bdi> · {t('search.modifiedOn', { date: date.format(new Date(hit.updatedAt)) })}
      </p>
      {pageHits.length > 0 && (
        <ul className="m-0 p-0 list-none flex flex-col gap-1" aria-label={t('search.hitsIn', { name: hit.name })}>
          {pageHits.map((h, i) => (
            <li key={i} className="text-sm text-fg flex gap-2">
              <Link to={documentHref(hit.id, { page: h.page, find: firstMark(h.snippet) })} className="shrink-0 label-mono text-primary" data-testid="hit-page">
                {t('search.page', { page: h.page })}
              </Link>
              <span>
                …<Snippet text={h.snippet} />…
              </span>
            </li>
          ))}
        </ul>
      )}
      {other.map((h, i) => (
        <p key={i} className="m-0 text-sm text-fg">
          <Snippet text={h.snippet} />
        </p>
      ))}
      {(hit.fields.length > 0 || hit.tags.length > 0) && (
        <p className="m-0 text-xs text-fg flex flex-wrap gap-x-3 gap-y-1">
          {hit.fields.map((f) => (
            <span key={f.key}>
              <span className="label-mono text-muted">{f.label}</span> <bdi>{f.value}</bdi>
            </span>
          ))}
          {hit.tags.length > 0 && (
            <span>
              <span className="label-mono text-muted">{t('search.tags')}</span> <bdi>{hit.tags.join(', ')}</bdi>
            </span>
          )}
        </p>
      )}
    </li>
  );
}

function PreviewPane({ hit, q, onClose }: { hit: SearchResultItem; q: string; onClose: () => void }) {
  const { t } = useTranslation();
  const h = hit.highlights.find((x) => x.page !== null);
  const page = h?.page ?? 1;
  return (
    <aside aria-labelledby="preview-heading" className="flex flex-col gap-3 p-3 border border-subtle rounded-card bg-surface sticky top-16">
      <div className="flex items-start gap-2">
        <h2 id="preview-heading" className="m-0 text-sm font-semibold text-ink break-words">
          {t('search.previewTitle', { name: hit.name })}
        </h2>
        <Button variant="ghost" className="ms-auto" onPress={onClose} aria-label={t('search.closePreview')}>
          <Icon name="close" />
        </Button>
      </div>
      <p className="m-0 label-mono text-muted">{t('search.page', { page })}</p>
      {hit.pageCount ? (
        <img src={pageImageUrl(hit.id, page, { size: 'view' })} alt={t('search.pageImage', { page, name: hit.name })} className="w-full border border-subtle bg-canvas" loading="lazy" />
      ) : (
        <p className="m-0 text-sm text-muted">{t('search.noPages')}</p>
      )}
      {h && (
        <p className="m-0 text-sm text-fg">
          …<Snippet text={h.snippet} />…
        </p>
      )}
      <LinkButton href={hitHref(hit, q)} variant="primary">
        {t('search.openDocument')}
      </LinkButton>
    </aside>
  );
}

/**
 * Search S10 (T5.40, T5.41): QueryInput with chips, folder scope, facets, results with highlighted snippets and hit
 * pages, a preview pane, Save search. All the state is in the URL. The result count is a polite live region.
 */
export function SearchPage() {
  const { t, i18n } = useTranslation();
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => readSearchUrl(params), [params]);
  const [dialog, setDialog] = useState<null | 'scope' | 'save'>(null);
  const update = (patch: Partial<SearchUrlState>, replace = false) => setParams(searchUrlParams({ ...state, ...patch }), { replace });
  const active = state.q.trim() !== '' || hasFilters(state.filters);

  const results = useInfiniteQuery({
    queryKey: searchQueryKey(state),
    queryFn: ({ pageParam, signal }) => search({ q: state.q, folderId: state.folderId, filters: state.filters, sort: state.sort, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: SearchResultPage) => last.nextCursor,
    enabled: active,
    placeholderData: keepPreviousData,
  });
  const items = results.data?.pages.flatMap((p) => p.items) ?? [];
  const first = results.data?.pages[0];
  const total = first?.totalEstimate ?? 0;
  const nf = new Intl.NumberFormat(intlLocale(i18n.language));
  const previewed = items.find((i) => i.id === state.preview) ?? null;
  const status = !active
    ? ''
    : results.isPending
      ? t('search.searching')
      : results.error
        ? problemMessage(results.error, t)
        : t('search.count', { count: total, formatted: nf.format(total) });

  return (
    <>
      <PageHeader
        title={t('search.title')}
        documentTitle={state.q ? t('search.titleFor', { q: state.q }) : t('search.title')}
        actions={
          <>
            <LinkButton href="/search/saved" variant="secondary">
              <Icon name="bookmark" />
              {t('nav.savedSearches')}
            </LinkButton>
            <Button variant="secondary" isDisabled={!active} onPress={() => setDialog('save')}>
              {t('search.save')}
            </Button>
          </>
        }
      />
      <div className="flex flex-col gap-3 mb-4">
        <QueryInput value={state.q} onSearch={(q) => update({ q, preview: null })} />
        <div className="flex flex-wrap items-end gap-x-4 gap-y-2 text-sm">
          <p className="m-0 flex flex-wrap items-center gap-2 text-fg" data-testid="search-scope">
            <span>{t('search.scope.label')}</span>
            {state.folderId ? <ScopeLabel folderId={state.folderId} /> : <span className="font-semibold text-ink">{t('search.scope.everywhere')}</span>}
            <Button variant="ghost" onPress={() => setDialog('scope')}>
              {t('search.scope.change')}
            </Button>
            {state.folderId && (
              <Button variant="ghost" onPress={() => update({ folderId: null, preview: null })}>
                {t('search.scope.clear')}
              </Button>
            )}
          </p>
          <Select
            label={t('search.sort.label')}
            className="ms-auto"
            selectedKey={state.sort}
            onSelectionChange={(k) => update({ sort: k as SearchSortOption })}
            items={(['relevance', 'modified', 'name'] as const).map((id) => ({ id, label: t(`search.sort.${id}`) }))}
          >
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
        </div>
        <p role="status" className={cx('m-0 text-sm text-fg', !status && 'sr-only')} data-testid="search-count">
          {status}
        </p>
      </div>

      {!active ? (
        <EmptyState icon="search" title={t('search.emptyTitle')} description={t('search.emptyBody')} />
      ) : (
        <div className={cx('grid gap-4', previewed ? 'lg:grid-cols-[15rem_minmax(0,1fr)_22rem]' : 'lg:grid-cols-[15rem_minmax(0,1fr)]')}>
          <div>{first && <FacetPanel facets={first.facets} filters={state.filters} onChange={(filters) => update({ filters, preview: null }, true)} />}</div>
          <section aria-labelledby="results-heading" className="flex flex-col gap-2 min-w-0" aria-busy={results.isFetching}>
            <h2 id="results-heading" className="sr-only">
              {t('search.results')}
            </h2>
            {results.isPending ? (
              <Spinner label={t('search.searching')} />
            ) : results.error ? (
              <p className="m-0 text-danger">{problemMessage(results.error, t)}</p>
            ) : items.length === 0 ? (
              <EmptyState icon="search" headingLevel={3} title={t('search.noResults')} description={t('search.noResultsBody')} />
            ) : (
              <>
                <ol className="m-0 p-0 list-none flex flex-col gap-2" aria-label={t('search.results')}>
                  {items.map((hit) => (
                    <ResultItem key={hit.id} hit={hit} q={state.q} isPreviewed={hit.id === state.preview} onPreview={() => update({ preview: hit.id === state.preview ? null : hit.id }, true)} />
                  ))}
                </ol>
                {results.hasNextPage && (
                  <Button className="self-center" onPress={() => void results.fetchNextPage()} isPending={results.isFetchingNextPage}>
                    {t('search.loadMore')}
                  </Button>
                )}
              </>
            )}
          </section>
          {previewed && <PreviewPane hit={previewed} q={state.q} onClose={() => update({ preview: null }, true)} />}
        </div>
      )}

      {dialog === 'scope' && <ScopeDialog onClose={() => setDialog(null)} onPick={(folderId) => update({ folderId, preview: null })} />}
      {dialog === 'save' && <SavedSearchDialog mode="create" query={toSavedQuery(state)} onClose={() => setDialog(null)} />}
    </>
  );
}
