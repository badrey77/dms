import { Icon } from '@dms/ui';
import { useTranslation } from 'react-i18next';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Whole units, rounded up for the future ("in 2 days") and down for the past ("1 day ago"). */
function span(ms: number, t: (key: string, o: { count: number }) => string): string {
  const abs = Math.abs(ms);
  return abs >= DAY
    ? t('tasks.sla.days', { count: Math.floor(abs / DAY) })
    : t('tasks.sla.hours', { count: Math.max(1, Math.floor(abs / HOUR)) });
}

/**
 * SLA text with an icon, never colour alone: "Due in 2 days", "Due soon: in 5 hours", "Overdue 1 day", "No due date". `overdue` comes from the
 * API; the clock only words the distance.
 */
export function Sla({
  dueAt,
  overdue,
  closed = false,
}: {
  dueAt: string | null;
  overdue: boolean;
  closed?: boolean;
}) {
  const { t, i18n } = useTranslation();
  if (!dueAt) return <span className="text-muted">{t('tasks.sla.none')}</span>;
  const when = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(dueAt));
  if (closed) {
    return (
      <span className="inline-flex items-center gap-1 text-fg" title={when}>
        <Icon name="history" size={14} aria-hidden />
        <time dateTime={dueAt}>{when}</time>
      </span>
    );
  }
  const left = Date.parse(dueAt) - Date.now();
  const tr = (k: string, o: { count: number }) => t(k, o);
  if (overdue || left < 0) {
    return (
      <span
        className="inline-flex items-center gap-1 text-danger font-medium"
        title={when}
        data-sla="overdue"
      >
        <Icon name="alert" size={14} aria-hidden />
        <time dateTime={dueAt}>{t('tasks.sla.overdue', { span: span(left, tr) })}</time>
      </span>
    );
  }
  const soon = left < DAY;
  return (
    <span
      className={`inline-flex items-center gap-1 ${soon ? 'text-warning font-medium' : 'text-fg'}`}
      title={when}
      data-sla={soon ? 'soon' : 'ontrack'}
    >
      <Icon name={soon ? 'alert' : 'history'} size={14} aria-hidden />
      <time dateTime={dueAt}>
        {soon
          ? t('tasks.sla.soon', { span: span(left, tr) })
          : t('tasks.sla.due', { span: span(left, tr) })}
      </time>
    </span>
  );
}
