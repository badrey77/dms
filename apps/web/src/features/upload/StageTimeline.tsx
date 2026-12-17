import type { IngestJob } from '@dms/api-client';
import { Icon, cx } from '@dms/ui';
import { useTranslation } from 'react-i18next';

export type StageStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

/** Status of each stage of the job's profile: the latest run of the stage, else the current stage (running), else pending. */
export function stageStatuses(job: Pick<IngestJob, 'stages' | 'runs' | 'stage' | 'status'> & { failure?: IngestJob['failure'] }): Array<{ stage: IngestJob['stages'][number]; status: StageStatus }> {
  return job.stages.map((stage) => {
    const runs = job.runs.filter((r) => r.stage === stage);
    const last = runs.at(-1);
    if (last && last.status !== 'pending') return { stage, status: last.status as StageStatus };
    if (job.status === 'failed' && (job.failure?.stage ?? job.stage) === stage) return { stage, status: 'failed' as const };
    if (job.stage === stage && (job.status === 'running' || job.status === 'queued')) return { stage, status: 'running' as const };
    return { stage, status: 'pending' as const };
  });
}

const ICON = { done: 'check', failed: 'alert', running: 'activity', skipped: 'close', pending: 'history' } as const;

/**
 * "scan ✓ register ✓ normalize ✓ cleanup ✓ ocr …": one item per stage of the profile. The state is always text for screen readers (never
 * the icon or colour alone).
 */
export function StageTimeline({ job }: { job: Pick<IngestJob, 'stages' | 'runs' | 'stage' | 'status'> & { failure?: IngestJob['failure'] } }) {
  const { t } = useTranslation();
  return (
    <ol className="m-0 p-0 list-none flex flex-wrap gap-x-3 gap-y-1" aria-label={t('stages.label')} data-testid="stage-timeline">
      {stageStatuses(job).map(({ stage, status }) => (
        <li
          key={stage}
          data-stage={stage}
          data-status={status}
          className={cx(
            'inline-flex items-center gap-1 text-xs',
            status === 'done' && 'text-success',
            status === 'failed' && 'text-danger font-semibold',
            status === 'running' && 'text-ink font-semibold',
            (status === 'pending' || status === 'skipped') && 'text-muted',
          )}
        >
          <Icon name={ICON[status]} size={12} />
          {t(`stage.${stage}`, { defaultValue: stage })}
          <span className="sr-only">: {t(`stages.status.${status}`)}</span>
        </li>
      ))}
    </ol>
  );
}
