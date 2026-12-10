import {
  getListFolderChildrenQueryKey,
  isApiError,
  listFolderChildren,
  useGetFolder,
  useGetRootFolder,
  type FolderChild,
  type FolderChildrenPage,
} from '@dms/api-client';
import { Breadcrumbs, Button, EmptyState, ErrorState, Icon, Link, LinkButton, Skeleton, Spinner } from '@dms/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { ForbiddenPage } from '../errors/ErrorPages';
import { FolderTree } from './FolderTree';
import { browseHref } from './paths';

const PAGE_SIZE = 50;

function useChildren(folderId: string | undefined) {
  return useInfiniteQuery({
    queryKey: [...getListFolderChildrenQueryKey(folderId ?? '', { limit: PAGE_SIZE }), 'infinite'],
    queryFn: ({ pageParam, signal }) =>
      listFolderChildren(folderId ?? '', { limit: PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: FolderChildrenPage) => last.nextCursor,
    enabled: !!folderId,
  });
}

function ChildrenTable({ folderName, items, rootId }: { folderName: string; items: FolderChild[]; rootId: string }) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <table className="w-full border-collapse text-sm bg-surface border border-subtle rounded-card">
      <caption className="sr-only">{t('browse.contents', { name: folderName })}</caption>
      <thead>
        <tr className="text-left">
          <th scope="col" className="label-mono text-muted font-medium px-3 py-2 border-b border-subtle">
            {t('browse.columnName')}
          </th>
          <th scope="col" className="label-mono text-muted font-medium px-3 py-2 border-b border-subtle">
            {t('browse.columnType')}
          </th>
          <th scope="col" className="label-mono text-muted font-medium px-3 py-2 border-b border-subtle">
            {t('browse.columnModified')}
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr key={item.id} className="min-h-row hover:bg-hover">
            <td className="px-3 py-2 border-b border-subtle">
              <span className="inline-flex items-center gap-2">
                <Icon name={item.kind === 'folder' ? 'folder' : 'document'} className="text-muted" />
                {item.kind === 'folder' ? (
                  <Link href={browseHref(item.id, rootId)}>{item.name}</Link>
                ) : (
                  <span className="text-ink">{item.name}</span>
                )}
              </span>
            </td>
            <td className="px-3 py-2 border-b border-subtle text-fg">
              {item.kind === 'folder' ? t('browse.typeFolder') : t('browse.typeDocument')}
            </td>
            <td className="px-3 py-2 border-b border-subtle text-fg">
              <time dateTime={item.updatedAt}>{date.format(new Date(item.updatedAt))}</time>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Read-only Browse page (T0.46): `/browse/:folderId?`, tree + breadcrumbs + contents + empty state. */
export function BrowsePage() {
  const { t } = useTranslation();
  const { folderId: paramId } = useParams();
  const root = useGetRootFolder({ query: { staleTime: 5 * 60_000 } });
  const folderId = paramId ?? root.data?.id;
  const folder = useGetFolder(folderId ?? '', { query: { enabled: !!folderId } });
  const children = useChildren(folderId);

  const error = root.error ?? folder.error;
  if (isApiError(error) && error.status === 403) return <ForbiddenPage />;
  if (isApiError(error) && (error.status === 404 || error.status === 400)) {
    return (
      <div className="bg-surface border border-subtle rounded-card">
        <ErrorState
          headingLevel={1}
          icon="folder"
          title={t('browse.folderNotFoundTitle')}
          description={t('browse.folderNotFoundBody')}
          code={error.code}
          actions={<LinkButton href="/browse">{t('browse.backToRoot')}</LinkButton>}
        />
      </div>
    );
  }
  if (error) throw error; // route error boundary (offline / server error)
  if (children.error) throw children.error;

  if (!root.data || !folder.data) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Spinner label={t('browse.loadingFolder')} />
        <Skeleton lines={4} className="max-w-xl" />
      </div>
    );
  }

  const rootId = root.data.id;
  const current = folder.data;
  const crumbs = [
    ...current.ancestors.map((a) => ({ id: a.id, label: a.name, href: browseHref(a.id, rootId) })),
    { id: current.id, label: current.name },
  ];
  const items = children.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="flex gap-6 min-h-0">
      <aside aria-labelledby="folders-heading" className="hidden lg:block w-64 shrink-0">
        <h2 id="folders-heading" className="label-mono text-muted m-0 mb-2 px-1">
          {t('browse.folders')}
        </h2>
        <div className="bg-surface border border-subtle rounded-card p-1">
          <FolderTree
            rootId={rootId}
            rootName={root.data.name}
            currentId={current.id}
            pathIds={current.ancestors.map((a) => a.id)}
          />
        </div>
      </aside>

      <div className="flex-1 min-w-0">
        <PageHeader
          title={current.name}
          documentTitle={`${t('browse.title')}: ${current.name}`}
          before={<Breadcrumbs aria-label={t('browse.breadcrumbs')} items={crumbs} />}
        />
        {children.isPending ? (
          <Spinner label={t('browse.loadingFolder')} />
        ) : items.length === 0 ? (
          <div className="bg-surface border border-subtle rounded-card">
            <EmptyState title={t('browse.emptyTitle')} description={t('browse.emptyBody')} />
          </div>
        ) : (
          <>
            <p className="mt-0 text-muted" aria-live="polite">
              {t('browse.itemCount', { count: items.length })}
            </p>
            <ChildrenTable folderName={current.name} items={items} rootId={rootId} />
            {children.hasNextPage && (
              <div className="flex justify-center mt-4">
                <Button onPress={() => void children.fetchNextPage()} isPending={children.isFetchingNextPage}>
                  {t('browse.loadMore')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
