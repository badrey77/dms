import { Banner, Button, ErrorState, Spinner } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { useRedaction } from './RedactionContext';

/** Progress and failure of a redaction run, above the pages (T11.40). */
export function RedactionBanner({ canRedact }: { canRedact: boolean }) {
  const { t } = useTranslation();
  const r = useRedaction();
  if (!r) return null;
  if (r.activeRun) {
    return (
      <div role="status" data-testid="redaction-progress">
        <Banner tone="info" title={t('redaction.progressTitle', { revision: r.activeRun.revision })}>
          <span className="inline-flex items-center gap-2">
            <Spinner label={t('redaction.progressTitle', { revision: r.activeRun.revision })} />
            {r.activeRun.status === 'requested' ? t('redaction.progressQueued') : t('redaction.progressRunning')}
          </span>
        </Banner>
      </div>
    );
  }
  if (r.failedRun && canRedact) {
    return (
      <Banner tone="danger" title={t('redaction.failedTitle', { revision: r.failedRun.revision })}>
        {t('redaction.failedBody', { message: r.failedRun.error?.message ?? '' })}
      </Banner>
    );
  }
  return null;
}

/** What a caller without VIEW_UNREDACTED sees while the first redacted copy is made (`409 REDACTION_PENDING` on every content route). */
export function RedactionPendingState({ onRefresh }: { onRefresh: () => void }) {
  const { t } = useTranslation();
  return (
    <div role="status" data-testid="redaction-pending">
      <ErrorState
        icon="shield"
        title={t('redaction.pendingTitle')}
        description={t('redaction.pendingBody')}
        actions={<Button onPress={onRefresh}>{t('redaction.refresh')}</Button>}
      />
    </div>
  );
}
