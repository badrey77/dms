import { listDocumentActivity, type ActivityPage } from '@dms/api-client';
import { Avatar, Button, Spinner } from '@dms/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { intlLocale } from '../../app/i18n';

const PAGE = 20;

/** Readable label for an audit action, e.g. `document.checked_in` → "Checked in". Unknown actions are humanized. */
export function activityLabel(action: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const tail = action.split('.').pop() ?? action;
  const fallback = tail.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  return t(`activity.actions.${action.replace(/\./g, '_')}`, { defaultValue: fallback });
}

/** Activity tab (T1.46): `GET /documents/{id}/activity`, newest first, paged ("Load more"), actor, action, time. */
export function ActivityTab({ documentId }: { documentId: string }) {
  const { t, i18n } = useTranslation();
  const activity = useInfiniteQuery({
    queryKey: ['activity', documentId],
    queryFn: ({ pageParam, signal }) =>
      listDocumentActivity(documentId, { limit: PAGE, ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: ActivityPage) => last.nextCursor,
    staleTime: 0,
  });
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });

  if (activity.isPending) return <Spinner label={t('activity.loading')} />;
  if (activity.error) return <p className="m-0 text-danger">{problemMessage(activity.error, t)}</p>;
  const items = activity.data.pages.flatMap((p) => p.items);
  if (items.length === 0) return <p className="m-0 text-muted">{t('activity.empty')}</p>;

  return (
    <div className="flex flex-col gap-3">
      <ol className="m-0 p-0 list-none flex flex-col" aria-label={t('activity.list')}>
        {items.map((e) => (
          <li key={e.id} className="flex gap-3 py-2 border-b border-subtle" data-testid="activity-row">
            <Avatar name={e.actor?.displayName ?? t('activity.system')} />
            <div className="min-w-0">
              <p className="m-0 text-ink">
                <span className="font-semibold" data-testid="activity-action">
                  {activityLabel(e.action, t)}
                </span>
                {e.versionNo != null && <span className="text-fg"> · v{e.versionNo}</span>}
              </p>
              <p className="m-0 text-sm text-fg">
                {e.actor?.displayName ?? t('activity.system')} · <time dateTime={e.occurredAt}>{date.format(new Date(e.occurredAt))}</time>
              </p>
              {typeof e.details.comment === 'string' && <p className="m-0 text-sm text-ink">“{e.details.comment}”</p>}
              {e.action === 'document.renamed' && typeof e.details.to === 'string' && (
                <p className="m-0 text-sm text-fg">{t('activity.renamedTo', { name: e.details.to })}</p>
              )}
              {e.action === 'document.moved' && typeof e.details.toName === 'string' && (
                <p className="m-0 text-sm text-fg">{t('activity.movedTo', { path: e.details.toName })}</p>
              )}
            </div>
          </li>
        ))}
      </ol>
      {activity.hasNextPage && (
        <Button onPress={() => void activity.fetchNextPage()} isPending={activity.isFetchingNextPage}>
          {t('activity.loadMore')}
        </Button>
      )}
    </div>
  );
}
