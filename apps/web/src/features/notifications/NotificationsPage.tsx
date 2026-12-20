import { readAllNotifications, readNotification, type NotificationOutput } from '@dms/api-client';
import { Banner, Button, EmptyState, Link, Spinner } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { NotificationList } from './NotificationList';
import { invalidateNotifications, useNotifications } from './queries';

/** Full notifications page: all or unread only, Mark all read, a link to the settings. */
export function NotificationsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const list = useNotifications(unreadOnly ? { unread: 'true', limit: 100 } : { limit: 100 });
  const done = () => void invalidateNotifications(qc);
  const markRead = useMutation({ mutationFn: (n: NotificationOutput) => readNotification(n.id), onSettled: done });
  const markAll = useMutation({ mutationFn: () => readAllNotifications(), onSettled: done });
  const unread = list.data?.unreadCount ?? 0;
  return (
    <div className="flex flex-col gap-4 max-w-3xl">
      <PageHeader
        title={t('notifications.title')}
        actions={
          <span className="flex gap-2">
            <Button onPress={() => setUnreadOnly((v) => !v)} aria-pressed={unreadOnly}>
              {unreadOnly ? t('notifications.showAll') : t('notifications.showUnread')}
            </Button>
            <Button onPress={() => markAll.mutate()} isDisabled={unread === 0 || markAll.isPending}>
              {t('notifications.markAllRead')}
            </Button>
          </span>
        }
      />
      <p className="m-0 text-sm text-fg">
        {t('notifications.intro')} <Link href="/settings/notifications">{t('notifications.settings')}</Link>
      </p>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="check" title={t('notifications.emptyTitle')} description={t('notifications.emptyBody')} />
        </div>
      ) : (
        <div className="bg-surface border border-subtle rounded-card">
          <NotificationList
            items={list.data.items}
            label={t('notifications.title')}
            onOpen={(n) => {
              if (!n.read) markRead.mutate(n);
            }}
          />
        </div>
      )}
    </div>
  );
}
