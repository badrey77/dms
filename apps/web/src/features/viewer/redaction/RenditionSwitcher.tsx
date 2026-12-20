import { Segment, SegmentedControl } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { useRedaction, type Rendition } from './RedactionContext';

/**
 * `Original | Redacted r1` (T11.40): shown to callers who may see the original once a redacted copy exists. Callers without
 * VIEW_UNREDACTED get no switcher: the server only gives them the redacted copy, so they only see a label.
 */
export function RenditionSwitcher() {
  const { t } = useTranslation();
  const r = useRedaction();
  if (!r || r.revision === null) return null;
  const label = t('redaction.redactedRevision', { revision: r.revision });
  if (!r.canViewUnredacted) {
    return (
      <span className="text-sm text-muted" data-testid="rendition-label">
        {label}
      </span>
    );
  }
  return (
    <SegmentedControl aria-label={t('redaction.rendition')} value={r.selected} onChange={(k) => r.select(k as Rendition)}>
      <Segment id="original">{t('redaction.original')}</Segment>
      <Segment id="redacted">{label}</Segment>
    </SegmentedControl>
  );
}
