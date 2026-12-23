import type { DocumentLock, DocumentStatusName, HoldRefOutput } from '@dms/api-client';
import { StatusPill } from '@dms/ui';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

export interface StatusSource {
  status?: DocumentStatusName;
  processingStage?: string | null;
  lock?: DocumentLock | null;
  legalHold?: boolean;
  holds?: HoldRefOutput[];
  isRecord?: boolean;
}

/** Statuses during which the pipeline still works on the document (the browser polls while any row has one). */
export function isProcessing(item: StatusSource): boolean {
  return item.status === 'captured' || item.status === 'processing';
}

/** The "Legal hold" and "Record" pills (Phase 14), with the names of the holds as a tooltip. */
function recordPills(item: StatusSource, t: TFunction) {
  const pills = [];
  if (item.legalHold) {
    pills.push(
      <span key="hold" title={item.holds?.map((h) => h.name).join(', ')}>
        <StatusPill tone="records" icon="shield" className="normal-case">
          {t('status.legalHold')}
        </StatusPill>
      </span>,
    );
  }
  if (item.isRecord) {
    pills.push(
      <StatusPill key="record" tone="records" icon="lock" className="normal-case">
        {t('status.record')}
      </StatusPill>,
    );
  }
  return pills;
}

/** Just the records pills, for lists that show no other status (home, search results). */
export function RecordPills({ item }: { item: StatusSource }) {
  const { t } = useTranslation();
  const pills = recordPills(item, t);
  return pills.length === 0 ? null : <span className="inline-flex flex-wrap gap-1">{pills}</span>;
}

/**
 * Status badges for a document. Every badge carries text (never colour or an icon alone): "Processing",
 * "Failed", "Needs review", "Checked out by you" / "Checked out by Alice Martin", "Legal hold".
 */
export function DocumentStatusBadges({ item, meId, showStage = false, wrap = true }: { item: StatusSource; meId: string; showStage?: boolean; wrap?: boolean }) {
  const { t } = useTranslation();
  const pills = [];
  if (isProcessing(item)) {
    pills.push(
      <StatusPill key="processing" tone="pipeline">
        {showStage && item.processingStage
          ? t('status.processingStage', { stage: t(`stage.${item.processingStage}`, { defaultValue: item.processingStage }) })
          : t('status.processing')}
      </StatusPill>,
    );
  } else if (item.status === 'failed') {
    pills.push(
      <StatusPill key="failed" tone="danger" icon="alert">
        {t('status.failed')}
      </StatusPill>,
    );
  } else if (item.status === 'disposed') {
    pills.push(
      <StatusPill key="disposed" tone="neutral" icon="trash" className="normal-case">
        {t('status.disposed')}
      </StatusPill>,
    );
  } else if (item.status === 'review') {
    pills.push(
      <StatusPill key="review" tone="pipeline">
        {t('status.review')}
      </StatusPill>,
    );
  }
  if (item.lock) {
    pills.push(
      <StatusPill key="lock" icon="lock">
        {item.lock.lockedBy.id === meId ? t('lock.byYou') : t('lock.byOther', { name: item.lock.lockedBy.displayName })}
      </StatusPill>,
    );
  }
  pills.push(...recordPills(item, t));
  if (pills.length === 0) return null;
  // Grid rows have a fixed height: there the pills stay on one line (the column is wide enough for "Record" + "Legal hold").
  return <span className={`inline-flex gap-1 ${wrap ? 'flex-wrap' : 'flex-nowrap whitespace-nowrap'}`}>{pills}</span>;
}

/**
 * The workflow part of a document's lifecycle (T12.42): **In workflow** while a run is going, **Filed** after a reject or cancel, **Active**
 * once approved. Text first; the pill only adds an icon and a tone. Other statuses are the job of `DocumentStatusBadges`.
 */
export function LifecycleBadge({ status }: { status?: DocumentStatusName }) {
  const { t } = useTranslation();
  if (status === 'in_workflow') {
    return (
      <span data-testid="lifecycle-badge">
        <StatusPill tone="primary" icon="activity" className="normal-case">
          {t('status.lifecycle.in_workflow')}
        </StatusPill>
      </span>
    );
  }
  if (status === 'filed') return <StatusPill className="normal-case">{t('status.lifecycle.filed')}</StatusPill>;
  if (status === 'active') {
    return (
      <StatusPill tone="success" icon="check" className="normal-case">
        {t('status.lifecycle.active')}
      </StatusPill>
    );
  }
  return null;
}
