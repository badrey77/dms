import { contentUrl, newIdempotencyKey, restoreVersion, useListDocumentVersions } from '@dms/api-client';
import { Banner, Button, Dialog, Icon, Link, LinkButton, Spinner, StatusPill, buttonClass, cx, useToast } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';
import { compareHref, documentHref } from './paths';
import { intlLocale } from '../../app/i18n';

export interface VersionsTabProps {
  documentId: string;
  currentVersionNo: number | null;
  viewingVersionNo: number | null;
  /** editContent and not checked out by someone else: "Restore as new version" is offered. */
  canRestore: boolean;
  /** Why "Restore" is disabled (a record is frozen): the control stays, disabled, with this text. */
  restoreBlocked?: string | null;
  onRestore: (versionNo: number) => void;
}

/**
 * "Compare v1 and v2" (T6.42): the two newest versions by default, any pair through the two pickers; opens S6.
 */
function CompareEntry({ documentId, versionNos }: { documentId: string; versionNos: number[] }) {
  const { t } = useTranslation();
  const sorted = [...versionNos].sort((x, y) => x - y);
  const [a, setA] = useState(sorted.at(-2) ?? sorted[0]!);
  const [b, setB] = useState(sorted.at(-1) ?? sorted[0]!);
  const pick = 'h-control px-2 rounded-control border border-control bg-surface text-ink text-sm';
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return (
    <div
      role="group"
      aria-label={t('compare.entry')}
      className="flex flex-col gap-2 py-3 px-2 border-b border-subtle"
      data-testid="compare-entry"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm text-ink">
        <label className="flex items-center gap-1">
          {t('compare.pickA')}
          <select className={pick} value={a} onChange={(e) => setA(Number(e.target.value))}>
            {sorted.map((n) => (
              <option key={n} value={n}>
                v{n}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1">
          {t('compare.pickB')}
          <select className={pick} value={b} onChange={(e) => setB(Number(e.target.value))}>
            {sorted.map((n) => (
              <option key={n} value={n}>
                v{n}
              </option>
            ))}
          </select>
        </label>
      </div>
      {a === b ? (
        <p className="m-0 text-xs text-muted">{t('compare.pickTwo')}</p>
      ) : (
        <LinkButton href={compareHref(documentId, lo, hi)} className="w-fit">
          <Icon name="columns" />
          {t('compare.action', { a: lo, b: hi })}
        </LinkButton>
      )}
    </div>
  );
}

/**
 * Versions tab (T1.44, T3.42): number, author, date, comment; view an old version (read-only, "not current"
 * banner); download it; restore it as a new version.
 */
export function VersionsTab({ documentId, currentVersionNo, viewingVersionNo, canRestore, restoreBlocked, onRestore }: VersionsTabProps) {
  const { t, i18n } = useTranslation();
  const versions = useListDocumentVersions(documentId);
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });

  if (versions.isPending) return <Spinner label={t('viewer.loadingVersions')} />;
  if (versions.error) return <p className="m-0 text-danger">{problemMessage(versions.error, t)}</p>;

  return (
    <>
    {versions.data.items.length >= 2 && <CompareEntry documentId={documentId} versionNos={versions.data.items.map((v) => v.versionNo)} />}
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
              <Link href={documentHref(documentId, { version: isCurrent ? null : v.versionNo, tab: 'versions' })} className="font-semibold">
                v{v.versionNo}
                {/* Accessible name starts with the visible text (SC 2.5.3): "v1, view this version". */}
                <span className="sr-only">{t('viewer.viewVersionSuffix')}</span>
              </Link>
              {isCurrent && <StatusPill tone="success">{t('viewer.current')}</StatusPill>}
              {isViewing && !isCurrent && <StatusPill>{t('viewer.viewing')}</StatusPill>}
              {v.source === 'restore' && <span className="text-xs text-muted">{t('versions.restoredTag')}</span>}
            </div>
            <p className="m-0 text-fg text-sm">
              {v.createdBy.displayName} · <time dateTime={v.createdAt}>{date.format(new Date(v.createdAt))}</time>
            </p>
            {v.comment ? <p className="m-0 text-ink text-sm">“{v.comment}”</p> : <p className="m-0 text-muted text-sm">{t('viewer.noComment')}</p>}
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              {v.originalFilename && <span className="truncate">{v.originalFilename}</span>}
              {v.pageCount != null && <span>{t('viewer.pageCount', { count: v.pageCount })}</span>}
              <span className="ms-auto flex gap-1">
                {canRestore && !isCurrent && (
                  <Button variant="ghost" className="h-7 px-2 text-xs" onPress={() => onRestore(v.versionNo)} isDisabled={!!restoreBlocked} aria-describedby={restoreBlocked ? 'records-reason' : undefined}>
                    <Icon name="restore" size={14} />
                    {t('versions.restore')}
                    <span className="sr-only"> (v{v.versionNo})</span>
                  </Button>
                )}
                <a href={contentUrl(documentId, { version: v.versionNo, disposition: 'attachment' })} className={buttonClass('ghost', 'h-7 px-2 text-xs')}>
                  {t('viewer.downloadVersion', { n: v.versionNo })}
                </a>
              </span>
            </div>
          </li>
        );
      })}
    </ol>
    </>
  );
}

export interface RestoreVersionDialogProps {
  documentId: string;
  folderId: string;
  versionNo: number;
  currentVersionNo: number | null;
  etag: string | null;
  onClose: () => void;
  /** Called with the new current version number. */
  onRestored: (newVersionNo: number | null) => void;
}

/**
 * "Restore v1 as a new version?" (T3.42): `POST /documents/{id}/versions/{n}/restore` with an Idempotency-Key (one
 * per dialog, so a double click or a retry after a network error does not create two versions) and If-Match.
 */
export function RestoreVersionDialog({ documentId, folderId, versionNo, currentVersionNo, etag, onClose, onRestored }: RestoreVersionDialogProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [key] = useState(newIdempotencyKey);
  const restore = useMutation({
    mutationFn: () => restoreVersion(documentId, versionNo, { etag, idempotencyKey: key }),
    onSuccess: async ({ data }) => {
      const next = data.currentVersion?.versionNo ?? null;
      await Promise.all([invalidateDocument(qc, documentId), invalidateFolder(qc, folderId)]);
      toast({ tone: 'success', title: t('versions.restored', { from: versionNo, to: next ?? '' }) });
      onRestored(next);
    },
  });
  const next = (currentVersionNo ?? 0) + 1;
  return (
    <Dialog
      isOpen
      title={t('versions.confirmTitle', { n: versionNo })}
      onOpenChange={(open) => !open && !restore.isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={restore.isPending}>
            {t('items.cancel')}
          </Button>
          <Button variant="primary" isPending={restore.isPending} onPress={() => restore.mutate()}>
            {t('versions.confirm', { n: next })}
          </Button>
        </>
      )}
    >
      <p className="m-0">{t('versions.confirmBody', { from: versionNo, to: next })}</p>
      {restore.error && (
        <Banner tone="danger" className="mt-4" title={t('versions.failed')}>
          {problemMessage(restore.error, t)}
        </Banner>
      )}
    </Dialog>
  );
}
