import {
  VIEW_MODES,
  cancelCheckout,
  checkoutDocument,
  isApiError,
  useGetDocumentVersion,
  type Document,
  type ViewMode,
} from '@dms/api-client';
import {
  Banner,
  Button,
  ErrorState,
  Icon,
  KeyValueList,
  Link,
  LinkButton,
  Menu,
  MenuItem,
  Skeleton,
  Spinner,
  StatusPill,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  useToast,
} from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { useSession } from '../auth/session';
import { RenameDialog } from '../browse/ItemDialogs';
import { invalidateDocument, invalidateFolder, useDocument } from '../documents/queries';
import { useReextractText } from '../documents/reextract';
import { DocumentStatusBadges, LifecycleBadge, isProcessing } from '../documents/status';
import { StartWorkflowDialog } from '../workflow/StartWorkflowDialog';
import { WorkflowTab, canStartWorkflow, useDocumentWorkflows } from '../workflow/WorkflowTab';
import { ForbiddenPage } from '../errors/ErrorPages';
import { MoveDialog, TrashDialog } from '../files/MoveDialog';
import { useItemOperations } from '../files/operations';
import { PermissionsDialog } from '../permissions/PermissionsDialog';
import { ActivityTab } from './ActivityTab';
import { AnnotationsProvider } from './annotations/AnnotationsContext';
import { AnnotationsTab } from './annotations/AnnotationsTab';
import { CheckinDialog } from './CheckinDialog';
import { DocumentViewer } from './DocumentViewer';
import { DownloadMenu } from './DownloadMenu';
import { usePreferences } from '../settings/preferences';
import { VIEWER_TABS, documentHref, type ViewerTab } from './paths';
import { RestoreVersionDialog, VersionsTab } from './VersionsTab';
import { RedactionBanner, RedactionPendingState } from './redaction/RedactionBanner';
import { RedactionProvider, useRedaction } from './redaction/RedactionContext';
import { MetadataTab } from '../metadata/MetadataTab';
import { reasonText, useGuard } from '../records/guards';
import { DisposedStub } from '../records/DisposedStub';
import { RecordsTab } from '../records/RecordsTab';
import { intlLocale } from '../../app/i18n';

function InfoTab({ doc }: { doc: Document }) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  const v = doc.currentVersion;
  return (
    <KeyValueList
      items={[
        { key: 'name', label: t('viewer.name'), value: doc.name },
        { key: 'status', label: t('viewer.status'), value: t(`status.lifecycle.${doc.status}`, { defaultValue: doc.status }) },
        ...(v
          ? [
              { key: 'version', label: t('viewer.version'), value: `v${v.versionNo}` },
              { key: 'pages', label: t('viewer.pages'), value: v.pageCount != null ? String(v.pageCount) : '—' },
              { key: 'type', label: t('viewer.fileType'), value: v.mime ?? '—' },
              { key: 'file', label: t('viewer.originalFile'), value: v.originalFilename ?? '—' },
            ]
          : []),
        { key: 'createdBy', label: t('viewer.createdBy'), value: doc.createdBy.displayName },
        { key: 'created', label: t('viewer.created'), value: date.format(new Date(doc.createdAt)) },
        { key: 'modified', label: t('viewer.modified'), value: date.format(new Date(doc.updatedAt)) },
      ]}
    />
  );
}

/**
 * Holds the viewer back until the redaction state is known (callers without VIEW_UNREDACTED would otherwise hit
 * `409 REDACTION_PENDING` on a version whose first redacted copy is still being made), shows "Redaction in progress"
 * instead of it, and remounts the pages and the Text view when the copy on screen changes.
 */
export function RedactionGate({ rights, children }: { rights: readonly string[]; children: ReactNode }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const r = useRedaction();
  if (!r) return <>{children}</>;
  if (!rights.includes('viewUnredacted') && !r.ready) return <Spinner label={t('viewer.loading')} />;
  if (r.blocked) {
    return <RedactionPendingState onRefresh={() => void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/api/v1/documents/') })} />;
  }
  return <Fragment key={r.contentKey}>{children}</Fragment>;
}

/** Viewer v1 (T1.43–T1.46): header, lock banner, page images, Info / Versions / Activity tabs, checkout / check-in. */
export function DocumentPage() {
  const { t, i18n } = useTranslation();
  const { user } = useSession();
  const { toast } = useToast();
  const qc = useQueryClient();
  const { documentId = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const query = useDocument(documentId);
  const [dialog, setDialog] = useState<null | 'checkin' | 'rename' | 'permissions' | 'move' | 'trash' | 'workflow'>(null);
  const runs = useDocumentWorkflows(documentId);
  const [restoring, setRestoring] = useState<number | null>(null);
  const { preferences } = usePreferences();
  const navigate = useNavigate();
  const ops = useItemOperations();
  const guard = useGuard();
  const access = useAccess();
  const reextract = useReextractText();

  const doc = query.data?.data;
  const etag = query.data?.etag ?? null;
  const currentNo = doc?.currentVersion?.versionNo ?? null;
  const vParam = Number(search.get('v')) || null;
  const viewingOld = vParam !== null && currentNo !== null && vParam !== currentNo;
  const oldVersion = useGetDocumentVersion(documentId, vParam ?? 0, { query: { enabled: viewingOld } });
  const tabParam = search.get('tab') as ViewerTab | null;
  const tab: ViewerTab = tabParam && VIEWER_TABS.includes(tabParam) ? tabParam : 'info';
  const initialPage = Number(search.get('page')) || 1;
  const viewParam = search.get('view') as ViewMode | null;
  const view: ViewMode = viewParam && VIEW_MODES.includes(viewParam) ? viewParam : preferences.viewer.defaultMode;
  const initialFind = search.get('find') ?? '';

  const setParam = useCallback(
    (key: string, value: string | null) =>
      setSearch(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      ),
    [setSearch],
  );
  const onPageChange = useCallback((n: number) => setParam('page', n > 1 ? String(n) : null), [setParam]);
  const onViewChange = useCallback(
    (v: ViewMode) => setParam('view', v === preferences.viewer.defaultMode ? null : v),
    [setParam, preferences.viewer.defaultMode],
  );

  const onLockError = (e: unknown) => {
    toast({ tone: 'danger', title: t('lock.actionFailed'), description: problemMessage(e, t) });
    void invalidateDocument(qc, documentId);
  };
  const checkout = useMutation({
    mutationFn: () => checkoutDocument(documentId),
    onSuccess: async () => {
      await Promise.all([invalidateDocument(qc, documentId), doc && invalidateFolder(qc, doc.folderId)]);
      toast({ tone: 'success', title: t('lock.checkedOut') });
    },
    onError: onLockError,
  });
  const cancel = useMutation({
    mutationFn: () => cancelCheckout(documentId),
    onSuccess: async () => {
      await Promise.all([invalidateDocument(qc, documentId), doc && invalidateFolder(qc, doc.folderId)]);
      toast({ tone: 'success', title: t('lock.cancelled') });
    },
    onError: onLockError,
  });

  if (isApiError(query.error) && query.error.status === 403) return <ForbiddenPage />;
  if (isApiError(query.error) && (query.error.status === 404 || query.error.status === 400)) {
    return (
      <div className="bg-surface border border-subtle rounded-card">
        <ErrorState
          headingLevel={1}
          icon="document"
          title={t('viewer.notFoundTitle')}
          description={t('viewer.notFoundBody')}
          code={query.error.code}
          actions={<LinkButton href="/browse">{t('browse.backToRoot')}</LinkButton>}
        />
      </div>
    );
  }
  if (query.error) throw query.error;
  if (!doc) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Spinner label={t('viewer.loading')} />
        <Skeleton lines={4} className="max-w-xl" />
      </div>
    );
  }

  const lock = doc.lock;
  const mine = !!lock && lock.lockedBy.id === user.id;
  const lockedByOther = !!lock && !mine;
  // The server's lock overlay removes editContent for everyone but the holder: a lock held by someone else still
  // shows the (disabled) Check out button with the reason.
  const canEditContent = doc.rights.includes('editContent');
  const canEditMeta = doc.rights.includes('editMeta');
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  const viewingNo = viewingOld ? vParam : currentNo;
  const pageCount = (viewingOld ? oldVersion.data?.pageCount : doc.currentVersion?.pageCount) ?? 0;
  const processing = isProcessing(doc);
  // Restore needs editContent (the lock overlay already removes it for others) and no lock held by someone else.
  // Lifecycle guards (Phase 14): the control stays visible but disabled, with the translated reason, when the server says no.
  const checkOutReason = guard(doc, 'checkOut');
  const metaReason = guard(doc, 'editMetadata');
  const deleteReason = guard(doc, 'delete');
  const restoreReason = guard(doc, 'restoreVersion');
  const redactReason = guard(doc, 'redact');
  const canRestore = (canEditContent || !!restoreReason) && !lockedByOther && !processing;
  const holdText = doc.holds && doc.holds.length > 0 ? reasonText(t, i18n.language, { code: 'LEGAL_HOLD_ACTIVE', holds: doc.holds }) : null;
  const disposed = doc.status === 'disposed';
  const disposedText = disposed ? reasonText(t, i18n.language, { code: 'DISPOSED' }) : null;
  const recordText = doc.isRecord ? reasonText(t, i18n.language, { code: 'RECORD_FROZEN' }) : null;
  const effectiveRights = redactReason ? doc.rights.filter((r) => r !== 'redact') : doc.rights;
  const viewingMime = (viewingOld ? oldVersion.data?.mime : doc.currentVersion?.mime) ?? null;

  const lockActions = mine ? (
    <>
      <Button variant="primary" onPress={() => setDialog('checkin')}>
        <Icon name="upload" />
        {t('lock.checkin')}
      </Button>
      <Button onPress={() => cancel.mutate()} isPending={cancel.isPending}>
        <Icon name="unlock" />
        {t('lock.cancel')}
      </Button>
    </>
  ) : canEditContent || lockedByOther || checkOutReason ? (
    <Button
      onPress={() => checkout.mutate()}
      isPending={checkout.isPending}
      isDisabled={lockedByOther || processing || !!checkOutReason}
      aria-describedby={checkOutReason ? 'records-reason' : lockedByOther ? 'lock-reason' : undefined}
    >
      <Icon name="lock" />
      {t('lock.checkout')}
    </Button>
  ) : null;

  return (
    <RedactionProvider documentId={doc.id} versionNo={viewingNo} rights={doc.rights}>
    <div className="flex flex-col gap-3 min-h-0">
      <PageHeader
        title={doc.name}
        documentTitle={viewingOld ? `${doc.name} (v${vParam})` : doc.name}
        before={
          <Link href={`/browse/${encodeURIComponent(doc.folderId)}`} className="inline-flex items-center gap-1 text-sm w-fit">
            <Icon name="arrow-left" size={14} />
            {t('viewer.backToFolder')}
          </Link>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="primary" className="normal-case">
              <span data-testid="current-version">v{viewingNo ?? '—'}</span>
            </StatusPill>
            <DocumentStatusBadges item={doc} meId={user.id} showStage />
            <LifecycleBadge status={doc.status} />
            {lockActions}
            {(canEditMeta || metaReason) && (
              <Button onPress={() => setDialog('rename')} isDisabled={!!metaReason} aria-describedby={metaReason ? 'records-reason' : undefined}>
                <Icon name="pencil" />
                {t('browse.rename')}
              </Button>
            )}
            {doc.rights.includes('download') && viewingNo && <DownloadMenu documentId={doc.id} viewingVersionNo={viewingNo} currentVersionNo={currentNo} />}
            <Menu
              aria-label={t('viewer.moreActions')}
              onAction={(key) => (key === 'reextract' ? reextract.mutate(doc.id) : setDialog(key as 'permissions' | 'move' | 'trash' | 'workflow'))}
              trigger={
                <Button aria-label={t('viewer.moreActions')}>
                  <Icon name="more" />
                </Button>
              }
            >
              <MenuItem id="permissions" textValue={t('permissions.open')}>
                <Icon name="shield" />
                {t('permissions.open')}
              </MenuItem>
              {canStartWorkflow(doc, runs.data?.items) && (
                <MenuItem id="workflow" textValue={t('workflow.start')}>
                  <Icon name="activity" />
                  {t('workflow.start')}
                </MenuItem>
              )}
              {access.can('admin.pipeline') && !disposed && doc.status !== 'trashed' && (
                <MenuItem id="reextract" textValue={t('textReextract.action')}>
                  <Icon name="restore" />
                  {t('textReextract.action')}
                </MenuItem>
              )}
              {(canEditMeta || metaReason) && (
                <MenuItem id="move" textValue={metaReason ? `${t('ops.move.action')}: ${metaReason}` : t('ops.move.action')} isDisabled={!!metaReason}>
                  <Icon name="move" />
                  <span className="flex flex-col">
                    {t('ops.move.action')}
                    {metaReason && <span className="text-xs text-muted">{metaReason}</span>}
                  </span>
                </MenuItem>
              )}
              {(doc.rights.includes('delete') || deleteReason) && (
                <MenuItem id="trash" textValue={deleteReason ? `${t('ops.trash.action')}: ${deleteReason}` : t('ops.trash.action')} isDisabled={!!deleteReason}>
                  <Icon name="trash" />
                  <span className="flex flex-col">
                    {t('ops.trash.action')}
                    {deleteReason && <span className="text-xs text-muted" data-testid="delete-reason">{deleteReason}</span>}
                  </span>
                </MenuItem>
              )}
            </Menu>
          </div>
        }
      />

      {(recordText || holdText || disposedText) && (
        <Banner tone="info" title={t('records.banner.title')}>
          <span id="records-reason" data-testid="records-reason" className="flex flex-col">
            {disposedText && <span>{disposedText}</span>}
            {recordText && <span>{recordText}</span>}
            {holdText && <span>{holdText}</span>}
          </span>
        </Banner>
      )}
      {lock && (
        <Banner
          tone={mine ? 'info' : 'warning'}
          title={mine ? t('lock.byYou') : t('lock.byOther', { name: lock.lockedBy.displayName })}
        >
          <span id="lock-reason">
            {mine
              ? t('lock.mineBody', { since: date.format(new Date(lock.lockedAt)) })
              : t('lock.otherBody', { since: date.format(new Date(lock.lockedAt)) })}
          </span>
        </Banner>
      )}
      {viewingOld && (
        <Banner
          tone="warning"
          title={t('viewer.notCurrentTitle', { n: vParam })}
          actions={
            <>
              {canRestore && vParam && (
                <Button onPress={() => setRestoring(vParam)} isDisabled={!!restoreReason} aria-describedby={restoreReason ? 'records-reason' : undefined}>
                  <Icon name="restore" />
                  {t('versions.restore')}
                </Button>
              )}
              <LinkButton href={documentHref(doc.id, { tab })}>{t('viewer.viewCurrent', { n: currentNo })}</LinkButton>
            </>
          }
        >
          {t('viewer.notCurrentBody')}
        </Banner>
      )}

      <RedactionBanner canRedact={effectiveRights.includes('redact')} />
      <AnnotationsProvider documentId={doc.id} viewingVersionNo={viewingNo} currentVersionNo={currentNo} rights={effectiveRights}>
      <div className="flex gap-4 min-h-0 h-[calc(100vh-15rem)] min-h-[24rem]">
        <section aria-label={t('viewer.document')} className="flex-1 min-w-0 bg-surface border border-subtle rounded-card overflow-hidden">
          {disposed ? (
            <DisposedStub documentId={doc.id} />
          ) : pageCount > 0 && viewingNo ? (
            <RedactionGate rights={doc.rights}>
            <DocumentViewer
              key={`${doc.id}:${viewingNo}`}
              documentId={doc.id}
              documentName={doc.name}
              versionNo={viewingNo}
              pageCount={pageCount}
              mime={viewingMime}
              initialPage={initialPage}
              onPageChange={onPageChange}
              view={view}
              onViewChange={onViewChange}
              initialFind={initialFind}
            />
            </RedactionGate>
          ) : processing ? (
            <div className="flex flex-col items-center justify-center gap-3 h-full">
              <Spinner label={t('viewer.processing')} />
              <p className="m-0 text-fg">{t('viewer.processing')}</p>
            </div>
          ) : doc.status === 'failed' ? (
            <ErrorState title={t('viewer.failedTitle')} description={t('viewer.failedBody')} />
          ) : viewingOld && oldVersion.isPending ? (
            <Spinner label={t('viewer.loading')} />
          ) : (
            <ErrorState icon="image" title={t('viewer.noPagesTitle')} description={t('viewer.noPagesBody')} />
          )}
        </section>

        <aside aria-label={t('viewer.panel')} className={`${tab === 'metadata' ? 'w-96' : 'w-80'} shrink-0 bg-surface border border-subtle rounded-card overflow-auto px-3`}>
          <Tabs selectedKey={tab} onSelectionChange={(k) => setParam('tab', k === 'info' ? null : String(k))}>
            <TabList aria-label={t('viewer.panel')}>
              <Tab id="info">{t('viewer.tabInfo')}</Tab>
              <Tab id="metadata">{t('viewer.tabMetadata')}</Tab>
              <Tab id="versions">{t('viewer.tabVersions')}</Tab>
              <Tab id="annotations">{t('viewer.tabAnnotations')}</Tab>
              <Tab id="workflow">{t('viewer.tabWorkflow')}</Tab>
              <Tab id="records">{t('viewer.tabRecords')}</Tab>
              <Tab id="activity">{t('viewer.tabActivity')}</Tab>
            </TabList>
            <TabPanel id="info">
              <InfoTab doc={doc} />
            </TabPanel>
            <TabPanel id="metadata">
              <MetadataTab doc={doc} />
            </TabPanel>
            <TabPanel id="versions">
              {disposed ? (
                <p className="m-0 p-2 text-sm text-muted" data-testid="disposed-versions">{t('records.stub.noVersions')}</p>
              ) : (
              <VersionsTab
                documentId={doc.id}
                currentVersionNo={currentNo}
                viewingVersionNo={viewingNo}
                canRestore={canRestore}
                restoreBlocked={restoreReason}
                onRestore={setRestoring}
              />
              )}
            </TabPanel>
            <TabPanel id="annotations">
              <AnnotationsTab />
            </TabPanel>
            <TabPanel id="workflow">
              <WorkflowTab doc={doc} />
            </TabPanel>
            <TabPanel id="records">
              <RecordsTab doc={doc} />
            </TabPanel>
            <TabPanel id="activity">
              <ActivityTab documentId={doc.id} />
            </TabPanel>
          </Tabs>
        </aside>
      </div>
      </AnnotationsProvider>

      {restoring !== null && (
        <RestoreVersionDialog
          documentId={doc.id}
          folderId={doc.folderId}
          versionNo={restoring}
          currentVersionNo={currentNo}
          etag={etag}
          onClose={() => setRestoring(null)}
          onRestored={() => {
            setRestoring(null);
            setParam('v', null);
          }}
        />
      )}
      {dialog === 'checkin' && (
        <CheckinDialog
          document={doc}
          etag={etag}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            setParam('v', null);
          }}
        />
      )}
      {dialog === 'workflow' && <StartWorkflowDialog document={doc} onClose={() => setDialog(null)} onStarted={() => setParam('tab', 'workflow')} />}
      {dialog === 'permissions' && (
        <PermissionsDialog kind="document" id={doc.id} name={doc.name} parentId={doc.folderId} onClose={() => setDialog(null)} />
      )}
      {dialog === 'move' && (
        <MoveDialog
          items={[{ id: doc.id, kind: 'document', name: doc.name, rowVersion: doc.rowVersion }]}
          fromFolderId={doc.folderId}
          onClose={() => setDialog(null)}
          onMove={(target) => {
            setDialog(null);
            void ops.move([{ id: doc.id, kind: 'document', name: doc.name, rowVersion: doc.rowVersion }], doc.folderId, target);
          }}
        />
      )}
      {dialog === 'trash' && (
        <TrashDialog
          items={[{ id: doc.id, kind: 'document', name: doc.name }]}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            // Optimistic: back to the folder at once; a failure shows a toast there (and the row comes back).
            void navigate(`/browse/${encodeURIComponent(doc.folderId)}`);
            void ops.trash([{ id: doc.id, kind: 'document', name: doc.name, rowVersion: doc.rowVersion }], doc.folderId);
          }}
        />
      )}
      {dialog === 'rename' && (
        <RenameDialog item={{ id: doc.id, kind: 'document', name: doc.name, etag: etag ?? undefined }} parentId={doc.folderId} onClose={() => setDialog(null)} />
      )}
    </div>
    </RedactionProvider>
  );
}
