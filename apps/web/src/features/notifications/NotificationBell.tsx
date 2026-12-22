import { readAllNotifications, readNotification, type NotificationOutput } from '@dms/api-client';
import { Button, EmptyState, Icon, Link, Spinner } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { NotificationList } from './NotificationList';
import { invalidateNotifications, useNotifications } from './queries';

/**
 * Notification bell (T13.40): the unread count as a badge (text, read as part of the button name), a panel with the latest notifications
 * (title, time, read or unread, a link to the task or document; opening one marks it read), **Mark all read** and a link to the full page.
 * Live through `notification.created` on the realtime stream; the list also polls every 30 s. The panel is a disclosure inside the header
 * landmark (not a modal): Escape or a click outside closes it and Escape returns the focus to the bell.
 */
export function NotificationBell() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const list = useNotifications({ limit: 10 });
  const unread = list.data?.unreadCount ?? 0;
  const done = () => void invalidateNotifications(qc);
  const markRead = useMutation({ mutationFn: (n: NotificationOutput) => readNotification(n.id), onSettled: done });
  const markAll = useMutation({ mutationFn: () => readAllNotifications(), onSettled: done });

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      root.current?.querySelector<HTMLElement>('[data-testid="notification-bell"]')?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div
      ref={root}
      className="relative"
    >
      <Button
        variant="ghost"
        className="relative px-2"
        data-testid="notification-bell"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={unread ? t('notifications.bellUnread', { count: unread }) : t('notifications.bell')}
        onPress={() => setOpen((o) => !o)}
      >
        <Icon name="bell" size={18} aria-hidden />
        {unread > 0 && (
          <span
            data-testid="notification-badge"
            aria-hidden
            className="absolute -top-1 -end-1 min-w-5 h-5 px-1 rounded-full bg-ink text-white text-xs font-semibold inline-flex items-center justify-center"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </Button>
      {open && (
        <section
          id={panelId}
          aria-label={t('notifications.panel')}
          data-testid="notification-popover"
          className="signature bg-surface absolute end-0 top-full mt-2 z-40 w-96 max-w-[calc(100vw-1rem)] flex flex-col max-h-[70vh] animate-fade-in"
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-subtle">
            <h2 className="m-0 text-sm font-semibold text-ink">{t('notifications.title')}</h2>
            <Button
              onPress={() => markAll.mutate()}
              isDisabled={unread === 0 || markAll.isPending}
              data-testid="mark-all-read"
            >
              {t('notifications.markAllRead')}
            </Button>
          </div>
          <div className="overflow-auto">
            {list.isPending ? (
              <Spinner label={t('app.loading')} />
            ) : list.error ? (
              <p role="alert" className="m-0 p-3 text-sm text-danger">
                {problemMessage(list.error, t)}
              </p>
            ) : list.data.items.length === 0 ? (
              <EmptyState icon="check" title={t('notifications.emptyTitle')} description={t('notifications.emptyBody')} />
            ) : (
              <NotificationList
                items={list.data.items}
                label={t('notifications.title')}
                onOpen={(n) => {
                  if (!n.read) markRead.mutate(n);
                  setOpen(false);
                }}
              />
            )}
          </div>
          <div className="flex justify-between gap-2 px-3 py-2 border-t border-subtle text-sm">
            <Link href="/notifications" onPress={() => setOpen(false)}>
              {t('notifications.viewAll')}
            </Link>
            <Link href="/settings/notifications" onPress={() => setOpen(false)}>
              {t('notifications.settings')}
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}
