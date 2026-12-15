import {
  adminUsersQueryKey,
  isApiError,
  listAdminUsers,
  listRoles,
  rolesQueryKey,
  setUserRoles,
  setUserStatus,
  type AdminUser,
} from '@dms/api-client';
import {
  AlertDialog,
  Banner,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  Icon,
  Spinner,
  StatusPill,
  TextField,
  ZonePill,
  useToast,
  type DataTableColumn,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { useSession } from '../auth/session';
import { ForbiddenPage } from '../errors/ErrorPages';
import { InviteUserDialog } from './InviteUserDialog';

/** Roles dialog: the user's role set as checkboxes; saves `PUT /users/{id}/roles {roleIds}`. */
function UserRolesDialog({ user, onClose }: { user: AdminUser; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const roles = useQuery({ queryKey: rolesQueryKey, queryFn: ({ signal }) => listRoles(signal) });
  const [selected, setSelected] = useState<Set<string>>(() => new Set(user.roles.map((r) => r.id)));
  const save = useMutation({
    mutationFn: () => setUserRoles(user.id, [...selected]),
    onSuccess: async () => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['/api/v1/users'] }), qc.invalidateQueries({ queryKey: rolesQueryKey })]);
      toast({ tone: 'success', title: t('admin.users.rolesSaved', { name: user.displayName }) });
      onClose();
    },
  });
  return (
    <Dialog title={t('admin.users.rolesTitle', { name: user.displayName })} isOpen onOpenChange={(o) => !o && onClose()}>
      {roles.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
            <legend className="text-sm font-semibold text-ink mb-2">{t('admin.users.rolesLegend')}</legend>
            {roles.data?.items.map((r) => (
              <Checkbox
                key={r.id}
                isSelected={selected.has(r.id)}
                onChange={(on) =>
                  setSelected((s) => {
                    const next = new Set(s);
                    if (on) next.add(r.id);
                    else next.delete(r.id);
                    return next;
                  })
                }
              >
                <span className="flex flex-col">
                  <span>{r.name}</span>
                  {r.description && <span className="text-xs text-muted">{r.description}</span>}
                </span>
              </Checkbox>
            ))}
          </fieldset>
          {save.error && (
            <Banner tone="danger" role="alert">
              {problemMessage(save.error, t)}
            </Banner>
          )}
          <div className="flex justify-end gap-2">
            <Button onPress={onClose}>{t('items.cancel')}</Button>
            <Button type="submit" variant="primary" isPending={save.isPending}>
              {t('admin.save')}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/**
 * Admin → Users (A1, T2.42): search, roles, deactivate / reactivate (`PATCH /users/{id} {status}`). A disabled
 * user's next call answers 403 ACCOUNT_DISABLED, which their app turns into "Your account is disabled".
 */
export function AdminUsersPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user: me } = useSession();
  const access = useAccess();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(h);
  }, [q]);
  const [dialog, setDialog] = useState<null | { kind: 'roles' | 'deactivate'; user: AdminUser }>(null);
  const [inviting, setInviting] = useState(false);
  const users = useQuery({
    queryKey: adminUsersQueryKey(debounced),
    queryFn: ({ signal }) => listAdminUsers({ q: debounced || undefined }, signal),
    enabled: access.can('admin.users'),
  });
  const date = useMemo(() => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }), [i18n.language]);

  const status = useMutation({
    mutationFn: ({ user, active }: { user: AdminUser; active: boolean }) => setUserStatus(user.id, active ? 'active' : 'disabled'),
    onSuccess: (_d, { user, active }) => toast({ tone: 'success', title: t(active ? 'admin.users.reactivated' : 'admin.users.deactivated', { name: user.displayName }) }),
    onError: (e, { user }) => toast({ tone: 'danger', title: t('admin.users.statusFailed', { name: user.displayName }), description: problemMessage(e, t) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['/api/v1/users'] }),
  });

  const columns = useMemo<DataTableColumn<AdminUser>[]>(
    () => [
      {
        id: 'name',
        header: t('admin.users.columnName'),
        isRowHeader: true,
        sortValue: (u) => u.displayName,
        cell: (u) => (
          <span className="flex flex-col">
            <span className="font-medium">{u.displayName}</span>
            <span className="text-xs text-muted">{u.email}</span>
          </span>
        ),
      },
      { id: 'groups', header: t('admin.users.columnGroups'), cell: (u) => <span className="text-fg">{u.groups.map((g) => g.name).join(', ') || '—'}</span> },
      {
        id: 'roles',
        header: t('admin.users.columnRoles'),
        cell: (u) =>
          u.roles.length ? (
            <span className="inline-flex flex-wrap gap-1">
              {u.roles.map((r) => (
                <StatusPill key={r.id} className="normal-case">
                  {r.name}
                </StatusPill>
              ))}
            </span>
          ) : (
            <span className="text-muted">{t('admin.users.noRoles')}</span>
          ),
      },
      {
        id: 'status',
        header: t('admin.users.columnStatus'),
        sortValue: (u) => u.status,
        cell: (u) => {
          // `invited` (T5.07) is not in the generated status union yet.
          const status = u.status as string;
          return (
            <StatusPill
              tone={status === 'active' ? 'success' : status === 'invited' ? 'primary' : 'danger'}
              icon={status === 'disabled' ? 'user-off' : status === 'invited' ? 'mail' : undefined}
            >
              {t(`admin.users.status.${status}`, { defaultValue: status })}
            </StatusPill>
          );
        },
      },
      {
        id: 'lastLogin',
        header: t('admin.users.columnLastLogin'),
        sortValue: (u) => u.lastLoginAt ?? '',
        cell: (u) => (u.lastLoginAt ? <time dateTime={u.lastLoginAt}>{date.format(new Date(u.lastLoginAt))}</time> : <span className="text-muted">—</span>),
      },
      {
        id: 'actions',
        header: t('admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (u) => (
          <span className="flex gap-2">
            <Button onPress={() => setDialog({ kind: 'roles', user: u })} aria-label={t('admin.users.rolesFor', { name: u.displayName })}>
              <Icon name="key" />
              {t('admin.users.roles')}
            </Button>
            {u.status !== 'disabled' ? (
              <Button
                variant="danger"
                isDisabled={u.id === me.id}
                onPress={() => setDialog({ kind: 'deactivate', user: u })}
                aria-label={t('admin.users.deactivateUser', { name: u.displayName })}
              >
                {t('admin.users.deactivate')}
              </Button>
            ) : (
              <Button onPress={() => status.mutate({ user: u, active: true })} aria-label={t('admin.users.reactivateUser', { name: u.displayName })}>
                {t('admin.users.reactivate')}
              </Button>
            )}
          </span>
        ),
      },
    ],
    [t, date, me.id, status],
  );

  if (!access.isLoading && !access.can('admin.users')) return <ForbiddenPage />;
  if (isApiError(users.error) && users.error.status === 403) return <ForbiddenPage />;

  return (
    <>
      <PageHeader
        title={t('admin.users.title')}
        before={<div><ZonePill zone="admin">{t('nav.admin')}</ZonePill></div>}
        actions={
          <Button variant="primary" onPress={() => setInviting(true)}>
            <Icon name="mail" />
            {t('admin.invite.open')}
          </Button>
        }
      />
      <div className="flex flex-col gap-3">
        <TextField label={t('admin.users.search')} type="search" value={q} onChange={setQ} className="max-w-sm" />
        {users.isPending ? (
          <Spinner label={t('admin.users.loading')} />
        ) : users.error ? (
          <p className="m-0 text-danger">{problemMessage(users.error, t)}</p>
        ) : (
          <DataTable
            aria-label={t('admin.users.title')}
            columns={columns}
            rows={users.data.items}
            getRowId={(u) => u.id}
            getRowText={(u) => u.displayName}
            defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
            renderEmptyState={() => <p className="m-0 p-4 text-muted">{t('admin.users.noMatch')}</p>}
          />
        )}
      </div>
      {inviting && <InviteUserDialog onClose={() => setInviting(false)} />}
      {dialog?.kind === 'roles' && <UserRolesDialog user={dialog.user} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'deactivate' && (
        <AlertDialog
          isOpen
          destructive
          title={t('admin.users.deactivateTitle', { name: dialog.user.displayName })}
          confirmLabel={t('admin.users.deactivate')}
          cancelLabel={t('items.cancel')}
          onOpenChange={(o) => !o && setDialog(null)}
          onConfirm={() => status.mutate({ user: dialog.user, active: false })}
        >
          {t('admin.users.deactivateBody', { name: dialog.user.displayName })}
        </AlertDialog>
      )}
    </>
  );
}
