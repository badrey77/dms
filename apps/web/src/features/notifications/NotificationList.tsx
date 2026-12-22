import { type NotificationOutput } from '@dms/api-client';
import { Icon, Link } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';

/** Relative time ("5 minutes ago") in the UI language; falls back to the date for old items. */
export function useTimeAgo() {
  const { i18n } = useTranslation();
  const rtf = new Intl.RelativeTimeFormat(intlLocale(i18n.language), { numeric: 'auto' });
  return (iso: string) => {
    const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
    const abs = Math.abs(s);
    if (abs < 60) return rtf.format(0, 'second');
    if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
    if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
    if (abs < 86400 * 14) return rtf.format(Math.round(s / 86400), 'day');
    return new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }).format(new Date(iso));
  };
}

/**
 * Notification rows: unread ones carry a text marker and a bold title (not colour alone); the title is a link to `link` (a task or document).
 * Opening one marks it read (`onOpen`).
 */
export function NotificationList({
  items,
  label,
  onOpen,
}: {
  items: NotificationOutput[];
  label: string;
  onOpen: (n: NotificationOutput) => void;
}) {
  const { t } = useTranslation();
  const ago = useTimeAgo();
  return (
    <ul className="m-0 p-0 list-none flex flex-col" aria-label={label} data-testid="notification-list">
      {items.map((n) => (
        <li
          key={n.id}
          data-testid="notification"
          data-read={n.read}
          className="flex gap-2 px-3 py-2 border-b border-subtle last:border-b-0"
        >
          <Icon name={n.read ? 'check' : 'mail'} size={14} className="mt-1 shrink-0 text-muted" aria-hidden />
          <div className="flex flex-col min-w-0">
            {n.link ? (
              <Link href={n.link} onPress={() => onOpen(n)} className={n.read ? '' : 'font-semibold'}>
                <bdi>{n.title}</bdi>
              </Link>
            ) : (
              <button type="button" onClick={() => onOpen(n)} className={`text-start ${n.read ? '' : 'font-semibold'}`}>
                <bdi>{n.title}</bdi>
              </button>
            )}
            {n.body && <span className="text-sm text-fg truncate"><bdi>{n.body}</bdi></span>}
            <span className="text-xs text-muted">
              <time dateTime={n.createdAt}>{ago(n.createdAt)}</time>
              {' · '}
              {n.read ? t('notifications.read') : t('notifications.unread')}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
