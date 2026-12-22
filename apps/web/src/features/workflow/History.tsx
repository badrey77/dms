import type { WorkflowHistoryEventOutput } from '@dms/api-client';
import { Avatar } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';

const humanize = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/** "Approve" for an outcome key, "Approved" for a run result; unknown keys are humanized. */
export function useOutcomeLabel() {
  const { t } = useTranslation();
  return (key: string | null) =>
    key ? t(`workflow.outcome.${key}`, { defaultValue: humanize(key) }) : '';
}

/**
 * The steps of one run in order (T12.41 task detail, T12.42 Workflow tab): what happened, who did it, the outcome and comment, and when.
 * Claims and releases are kept (they show who held a group task) but read as secondary lines.
 */
export function HistoryList({
  events,
  label,
}: {
  events: WorkflowHistoryEventOutput[];
  label: string;
}) {
  const { t, i18n } = useTranslation();
  const outcomeLabel = useOutcomeLabel();
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <ol className="m-0 p-0 list-none flex flex-col" aria-label={label}>
      {events.map((e) => {
        const actor = e.actor?.displayName ?? t('activity.system');
        const secondary =
          e.kind === 'task_claimed' || e.kind === 'task_released' || e.kind === 'task_created';
        return (
          <li
            key={e.seq}
            className="flex gap-3 py-2 border-b border-subtle"
            data-testid="workflow-history-row"
            data-kind={e.kind}
          >
            <Avatar name={actor} />
            <div className="min-w-0">
              <p className={`m-0 ${secondary ? 'text-fg' : 'text-ink font-semibold'}`}>
                {t(`workflow.history.${e.kind}`, {
                  title: e.taskTitle ?? e.stepName ?? '',
                  step: e.stepName ?? '',
                  outcome: outcomeLabel(e.outcome),
                  defaultValue: humanize(e.kind),
                })}
              </p>
              <p className="m-0 text-sm text-fg">
                <bdi>{actor}</bdi> · <time dateTime={e.at}>{date.format(new Date(e.at))}</time>
              </p>
              {e.comment && <p className="m-0 text-sm text-ink">“{e.comment}”</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
