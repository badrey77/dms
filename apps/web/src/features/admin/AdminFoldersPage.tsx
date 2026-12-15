import { adminFoldersQueryKey, isApiError, listAdminFolders, takeFolderOwnership, type AdminFolderRow } from '@dms/api-client';
import { Banner, Button, DataTable, Dialog, Icon, LinkButton, Spinner, StatusPill, TextAreaField, ZonePill, useToast, type DataTableColumn } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { browseHref } from '../browse/paths';
import { ForbiddenPage } from '../errors/ErrorPages';
import { PermissionsDialog } from '../permissions/PermissionsDialog';
import { presetLabel, principalLabel } from '../permissions/rights';

type Access = 'none' | 'read' | 'manage';
const accessOf = (f: AdminFolderRow): Access => (f.callerRights.includes('manageAcl') ? 'manage' : f.callerRights.includes('readMeta') ? 'read' : 'none');

/** "/" → the tenant root's name; "/HR/Private" → "HR / Private". */
const pathLabel = (path: string, rootName: string) => (path === '/' ? rootName : path.split('/').filter(Boolean).join(' / '));
const displayPath = (f: AdminFolderRow) => pathLabel(f.path, f.name);

const whoHasWhat = (f: AdminFolderRow, t: TFunction) => f.entries.map((e) => `${principalLabel(e.principal, t)}: ${presetLabel(e.rights, t)}`).join(' · ');

/** Take ownership (T5.45): a required reason, then `POST /admin/folders/{id}/take-ownership`; audited (high severity). */
function TakeOwnershipDialog({ folder, onClose, onDone }: { folder: AdminFolderRow; onClose: () => void; onDone: (f: AdminFolderRow) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const take = useMutation({
    mutationFn: () => takeFolderOwnership(folder.id, reason.trim()),
    onSuccess: async (acl) => {
      await qc.invalidateQueries({ queryKey: adminFoldersQueryKey });
      toast({ tone: 'success', title: t('admin.folders.taken', { path: displayPath(folder) }) });
      onDone({ ...folder, inherited: acl.inherited, entries: acl.entries, callerRights: acl.rights });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) {
      setError(t('admin.folders.reasonRequired'));
      return;
    }
    take.mutate();
  };
  return (
    <Dialog title={t('admin.folders.takeTitle', { path: displayPath(folder) })} isOpen onOpenChange={(o) => !o && onClose()}>
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <Banner tone="warning" role="none">
          {t('admin.folders.takeBody')}
        </Banner>
        <TextAreaField
          label={t('admin.folders.reason')}
          value={reason}
          onChange={(v) => {
            setReason(v);
            setError(null);
          }}
          isRequired
          isInvalid={!!error}
          errorMessage={error ?? undefined}
        />
        {take.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(take.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="danger" isPending={take.isPending}>
            {t('admin.folders.take')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Admin → Folders (T5.45, needs `admin.acls`): every folder of the workspace in tree order (`GET /admin/folders`),
 * including the ones the administrator cannot read, with a permissions summary (own or inherited, who has what).
 * A readable folder opens the Permissions dialog (Enter on the row, or the button); a folder without admin access
 * offers Take ownership with a required reason.
 */
export function AdminFoldersPage() {
  const { t } = useTranslation();
  const access = useAccess();
  const folders = useQuery({ queryKey: adminFoldersQueryKey, queryFn: ({ signal }) => listAdminFolders(signal), enabled: access.can('admin.acls') });
  const [dialog, setDialog] = useState<null | { kind: 'permissions' | 'take'; folder: AdminFolderRow }>(null);
  const qc = useQueryClient();
  const byId = useMemo(() => new Map((folders.data?.items ?? []).map((f) => [f.id, f])), [folders.data]);

  const columns = useMemo<DataTableColumn<AdminFolderRow>[]>(
    () => [
      {
        id: 'folder',
        header: t('admin.folders.columnFolder'),
        isRowHeader: true,
        cell: (f) => (
          <span className="flex items-center gap-1.5 min-w-0" style={{ paddingInlineStart: `${f.depth * 1.25}rem` }}>
            <Icon name={accessOf(f) === 'none' ? 'lock' : 'folder'} className="text-muted shrink-0" />
            <span className="truncate font-medium">{f.name}</span>
            {f.depth > 1 && <span className="sr-only">({displayPath(f)})</span>}
          </span>
        ),
      },
      {
        id: 'source',
        header: t('admin.folders.columnSource'),
        cell: (f) =>
          f.inherited ? (
            <span className="text-fg">{t('admin.folders.inheritedFrom', { path: f.inheritedFrom ? pathLabel(f.inheritedFrom.path, byId.get(f.inheritedFrom.id)?.name ?? '/') : '—' })}</span>
          ) : (
            <StatusPill tone="neutral">{t('admin.folders.own')}</StatusPill>
          ),
      },
      { id: 'who', header: t('admin.folders.columnWho'), cell: (f) => <span className="text-sm text-fg" data-testid="folder-who">{whoHasWhat(f, t) || '—'}</span> },
      {
        id: 'access',
        header: t('admin.folders.columnAccess'),
        cell: (f) => {
          const a = accessOf(f);
          return (
            <StatusPill tone={a === 'none' ? 'danger' : a === 'manage' ? 'success' : 'neutral'} icon={a === 'none' ? 'lock' : undefined}>
              {t(`admin.folders.access.${a}`)}
            </StatusPill>
          );
        },
      },
      {
        id: 'actions',
        header: t('admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (f) =>
          accessOf(f) === 'none' ? (
            <Button variant="danger" onPress={() => setDialog({ kind: 'take', folder: f })} aria-label={t('admin.folders.takeFor', { path: displayPath(f) })}>
              <Icon name="key" />
              {t('admin.folders.takeOpen')}
            </Button>
          ) : (
            <span className="flex gap-1">
              <Button onPress={() => setDialog({ kind: 'permissions', folder: f })} aria-label={t('permissions.openFor', { name: displayPath(f) })}>
                <Icon name="shield" />
                {t('permissions.open')}
              </Button>
              <LinkButton variant="ghost" href={browseHref(f.id)} aria-label={t('admin.folders.openFolder', { path: displayPath(f) })}>
                {t('admin.folders.open')}
              </LinkButton>
            </span>
          ),
      },
    ],
    [t, byId],
  );

  if (!access.isLoading && !access.can('admin.acls')) return <ForbiddenPage />;
  if (isApiError(folders.error) && folders.error.status === 403) return <ForbiddenPage />;

  return (
    <>
      <PageHeader title={t('admin.folders.title')} before={<div><ZonePill zone="admin">{t('nav.admin')}</ZonePill></div>} />
      <p className="m-0 mb-3 text-sm text-fg max-w-3xl">{t('admin.folders.intro')}</p>
      {folders.isPending ? (
        <Spinner label={t('admin.folders.loading')} />
      ) : folders.error ? (
        <p className="m-0 text-danger">{problemMessage(folders.error, t)}</p>
      ) : (
        <DataTable
          aria-label={t('admin.folders.title')}
          columns={columns}
          rows={folders.data.items}
          manualSorting
          getRowId={(f) => f.id}
          getRowText={(f) => f.name}
          onRowAction={(id) => {
            const f = byId.get(id);
            if (f) setDialog({ kind: accessOf(f) === 'none' ? 'take' : 'permissions', folder: f });
          }}
        />
      )}
      {dialog?.kind === 'take' && (
        <TakeOwnershipDialog folder={dialog.folder} onClose={() => setDialog(null)} onDone={(f) => setDialog({ kind: 'permissions', folder: f })} />
      )}
      {dialog?.kind === 'permissions' && (
        <PermissionsDialog
          kind="folder"
          id={dialog.folder.id}
          name={displayPath(dialog.folder)}
          parentId={dialog.folder.parentId}
          onClose={() => {
            setDialog(null);
            void qc.invalidateQueries({ queryKey: adminFoldersQueryKey });
          }}
        />
      )}
    </>
  );
}
