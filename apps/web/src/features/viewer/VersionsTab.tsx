import { contentUrl, useListDocumentVersions } from '@dms/api-client';
import { Link, Spinner, StatusPill, buttonClass, cx } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { documentHref } from './paths';

export interface VersionsTabProps {
  documentId: string;
  currentVersionNo: number | null;
  viewingVersionNo: number | null;
}

/** Versions tab (T1.44): number, author, date, comment; view an old version (read-only, "not current" banner). */
export function VersionsTab({ documentId, currentVersionNo, viewingVersionNo }: VersionsTabProps) {
  const { t, i18n } = useTranslation();
  const versions = useListDocumentVersions(documentId);
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });

  if (versions.isPending) return <Spinner label={t('viewer.loadingVersions')} />;
  if (versions.error) return <p className="m-0 text-danger">{problemMessage(versions.error, t)}</p>;

  return (
    <ol className="m-0 p-0 list-none flex flex-col" aria-label={t('viewer.versionList')}>
      {versions.data.items.map((v) => {
        const isCurrent = v.versionNo === currentVersionNo;
        const isViewing = v.versionNo === (viewingVersionNo ?? currentVersionNo);
        return (
          <li
            key={v.id}
            className={cx('flex flex-col gap-1 py-3 px-2 border-b border-subtle', isViewing && 'bg-selected shadow-[inset_3px_0_0_var(--color-ink)]')}
            aria-current={isViewing ? 'true' : undefined}
            data-testid="version-row"
          >
            <div className="flex items-center gap-2">
              <Link
                href={documentHref(documentId, { version: isCurrent ? null : v.versionNo, tab: 'versions' })}
                className="font-semibold"
              >
                v{v.versionNo}
                {/* Accessible name starts with the visible text (SC 2.5.3): "v1, view this version". */}
                <span className="sr-only">{t('viewer.viewVersionSuffix')}</span>
              </Link>
              {isCurrent && <StatusPill tone="success">{t('viewer.current')}</StatusPill>}
              {isViewing && !isCurrent && <StatusPill>{t('viewer.viewing')}</StatusPill>}
            </div>
            <p className="m-0 text-fg text-sm">
              {v.createdBy.displayName} · <time dateTime={v.createdAt}>{date.format(new Date(v.createdAt))}</time>
            </p>
            {v.comment ? (
              <p className="m-0 text-ink text-sm">“{v.comment}”</p>
            ) : (
              <p className="m-0 text-muted text-sm">{t('viewer.noComment')}</p>
            )}
            <div className="flex items-center gap-3 text-xs text-muted">
              {v.originalFilename && <span className="truncate">{v.originalFilename}</span>}
              {v.pageCount != null && <span>{t('viewer.pageCount', { count: v.pageCount })}</span>}
              <a href={contentUrl(documentId, { version: v.versionNo, disposition: 'attachment' })} className={buttonClass('ghost', 'h-7 px-2 text-xs ml-auto')}>
                {t('viewer.downloadVersion', { n: v.versionNo })}
              </a>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
