import type { TaskOutput } from '@dms/api-client';
import { Icon } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Whole units, rounded up for the future ("in 2 days" for 47 h 59 min) and down for the past ("1 day ago"). */
function span(ms: number, t: (key: string, o: { count: number }) => string): string {
  const abs = Math.abs(ms);
  const round = ms > 0 ? Math.ceil : Math.floor;
  return abs >= DAY || (ms > 0 && abs > 23 * HOUR)
    ? t('tasks.sla.days', { count: Math.max(1, round(abs / DAY)) })
    : t('tasks.sla.hours', { count: Math.max(1, round(abs / HOUR)) });
}

/**
 * SLA text with an icon, never colour alone: "Due in 2 days", "Due soon: in 5 hours", "Overdue 1 day", "No due date". `overdue` comes from the
 * API; the clock only words the distance.
 */
export function Sla({
  dueAt,
  dueInMs,
  overdue,
  slaState,
  escalatedTo,
  escalatedAt,
  showEscalation = false,
  closed = false,
}: {
  dueAt: string | null;
  /** From the server clock (the shifted workspace clock in demos); the browser clock is the fallback. */
  dueInMs?: number | null;
  overdue: boolean;
  /** The server's SLA state; when absent it is derived from `dueAt` and `overdue`. */
  slaState?: TaskOutput['slaState'];
  escalatedTo?: TaskOutput['escalatedTo'];
  escalatedAt?: TaskOutput['escalatedAt'];
  /** Adds the "Escalated to X, when" line (task detail); the inbox shows the short text only. */
  showEscalation?: boolean;
  closed?: boolean;
}) {
  const { t, i18n } = useTranslation();
  if (!dueAt) return <span className="text-muted">{t('tasks.sla.none')}</span>;
  const when = new Intl.DateTimeFormat(intlLocale(i18n.language), {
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
  const left = dueInMs ?? Date.parse(dueAt) - Date.now();
  const tr = (k: string, o: { count: number }) => t(k, o);
  if (slaState === 'escalated') {
    const to = escalatedTo?.displayName ?? t('tasks.someone');
    const at = escalatedAt
      ? new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(escalatedAt))
      : '';
    return (
      <span className="inline-flex flex-col" data-sla="escalated" title={when}>
        <span className="inline-flex items-center gap-1 text-danger font-medium">
          <Icon name="alert" size={14} aria-hidden />
          <time dateTime={dueAt}>{t('tasks.sla.escalated', { span: span(left, tr) })}</time>
        </span>
        <span className="text-xs text-fg">
          {showEscalation ? t('tasks.sla.escalatedTo', { name: to, time: at }) : t('tasks.sla.escalatedToShort', { name: to })}
        </span>
      </span>
    );
  }
  if (slaState === 'overdue' || (!slaState && (overdue || left < 0))) {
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
  const soon = slaState ? slaState === 'due_soon' : left < DAY;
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
