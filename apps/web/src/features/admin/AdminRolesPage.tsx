import {
  PERMISSION_NAMES,
  adminUsersQueryKey,
  createRole,
  deleteRole,
  isApiError,
  listAdminUsers,
  listRoles,
  rolesQueryKey,
  setUserRoles,
  updateRole,
  type Role,
} from '@dms/api-client';
import {
  AlertDialog,
  Banner,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  Icon,
  IconButton,
  Option,
  Select,
  Spinner,
  StatusPill,
  TextAreaField,
  TextField,
  ZonePill,
  useToast,
  type DataTableColumn,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';

type FieldErrors = Partial<Record<'key' | 'name', string>>;

function fieldErrorsOf(error: unknown): FieldErrors {
  if (!isApiError(error)) return {};
  const list = (error.problem.errors as Array<{ path: string; message: string }> | undefined) ?? [];
  const out: FieldErrors = {};
  for (const e of list) if (e.path === 'key' || e.path === 'name') out[e.path] = e.message;
  if (error.code === 'NAME_CONFLICT') out.key = error.problem.title;
  return out;
}

/** Create or edit a custom role: key (create only), name, description, permissions (D-16 catalogue). */
function RoleEditorDialog({ role, onClose }: { role: Role | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [key, setKey] = useState(role?.key ?? '');
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState<Set<string>>(() => new Set(role?.permissions ?? []));
  const save = useMutation({
    mutationFn: () =>
      role
        ? updateRole(role.id, { name, description: description || null, permissions: [...perms] })
        : createRole({ key, name, description: description || undefined, permissions: [...perms] }),
    onSuccess: async (saved) => {
      await qc.invalidateQueries({ queryKey: rolesQueryKey });
      toast({ tone: 'success', title: t(role ? 'admin.roles.updated' : 'admin.roles.created', { name: saved.name }) });
      onClose();
    },
  });
  const errors = fieldErrorsOf(save.error);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <Dialog title={role ? t('admin.roles.editTitle', { name: role.name }) : t('admin.roles.newTitle')} isOpen size="lg" onOpenChange={(o) => !o && onClose()}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <div className="grid gap-3 md:grid-cols-2">
          <TextField
            label={t('admin.roles.key')}
            description={t('admin.roles.keyHelp')}
            value={key}
            onChange={setKey}
            isRequired
            isDisabled={!!role}
            isInvalid={!!errors.key}
            errorMessage={errors.key}
          />
          <TextField label={t('admin.roles.name')} value={name} onChange={setName} isRequired isInvalid={!!errors.name} errorMessage={errors.name} />
        </div>
        <TextAreaField label={t('admin.roles.description')} value={description} onChange={setDescription} rows={2} />
        <fieldset className="m-0 p-0 border-0">
          <legend className="text-sm font-semibold text-ink mb-2">{t('admin.roles.permissions')}</legend>
          <div className="grid gap-2 md:grid-cols-2">
            {PERMISSION_NAMES.map((p) => (
              <Checkbox
                key={p}
                isSelected={perms.has(p)}
                onChange={(on) =>
                  setPerms((s) => {
                    const next = new Set(s);
                    if (on) next.add(p);
                    else next.delete(p);
                    return next;
                  })
                }
              >
                <span className="flex flex-col">
                  <span>{t(`permissionNames.${p.replace('.', '_')}`)}</span>
                  <span dir="ltr" className="text-xs text-muted font-mono">{p}</span>
                </span>
              </Checkbox>
            ))}
          </div>
        </fieldset>
        {save.error && !errors.key && !errors.name && (
          <Banner tone="danger" role="alert">
            {problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {role ? t('admin.save') : t('admin.roles.create')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Members of a role: add a user (assign the role) or remove one (`PUT /users/{id}/roles {roleIds}`). */
function RoleMembersDialog({ role, onClose }: { role: Role; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const users = useQuery({ queryKey: adminUsersQueryKey(''), queryFn: ({ signal }) => listAdminUsers({}, signal) });
  const [pick, setPick] = useState<string | null>(null);
  const has = (u: { roles: Array<{ id: string }> }) => u.roles.some((r) => r.id === role.id);
  const members = (users.data?.items ?? []).filter(has);
  const others = (users.data?.items ?? []).filter((u) => !has(u) && u.status === 'active');
  const change = useMutation({
    mutationFn: ({ userId, add }: { userId: string; add: boolean }) => {
      const u = users.data!.items.find((x) => x.id === userId)!;
      const ids = u.roles.map((r) => r.id);
      return setUserRoles(u.id, add ? [...ids, role.id] : ids.filter((r) => r !== role.id));
    },
    onSuccess: async (u, { add }) => {
      setPick(null);
      await Promise.all([qc.invalidateQueries({ queryKey: ['/api/v1/users'] }), qc.invalidateQueries({ queryKey: rolesQueryKey })]);
      toast({ tone: 'success', title: t(add ? 'admin.roles.memberAdded' : 'admin.roles.memberRemoved', { name: u.displayName, role: role.name }) });
    },
  });
  return (
    <Dialog title={t('admin.roles.membersTitle', { name: role.name })} isOpen size="md" onOpenChange={(o) => !o && onClose()}>
      {users.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : users.error ? (
        <Banner tone="danger">{problemMessage(users.error, t)}</Banner>
      ) : (
        <div className="flex flex-col gap-4">
          {members.length === 0 ? (
            <p className="m-0 text-muted">{t('admin.roles.noMembers')}</p>
          ) : (
            <ul className="m-0 p-0 list-none flex flex-col border border-subtle rounded-card" aria-label={t('admin.roles.membersList', { name: role.name })}>
              {members.map((u) => (
                <li key={u.id} className="flex items-center gap-2 px-3 py-1.5 border-b border-subtle last:border-b-0">
                  <span className="flex-1 min-w-0">
                    {u.displayName} <span className="text-muted text-sm"><bdi dir="ltr">{u.email}</bdi></span>
                  </span>
                  <IconButton aria-label={t('admin.roles.removeMember', { name: u.displayName, role: role.name })} onPress={() => change.mutate({ userId: u.id, add: false })}>
                    <Icon name="close" />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (pick) change.mutate({ userId: pick, add: true });
            }}
          >
            <Select
              label={t('admin.roles.addMember')}
              placeholder={t('admin.roles.chooseUser')}
              selectedKey={pick}
              onSelectionChange={(k) => setPick(k === null ? null : String(k))}
              items={others}
              className="flex-1"
            >
              {(u) => (
                <Option id={u.id} textValue={u.displayName}>
                  {u.displayName}
                </Option>
              )}
            </Select>
            <Button type="submit" isDisabled={!pick} isPending={change.isPending}>
              <Icon name="plus" />
              {t('admin.roles.add')}
            </Button>
          </form>
          {change.error && (
            <Banner tone="danger" role="alert">
              {problemMessage(change.error, t)}
            </Banner>
          )}
          <div className="flex justify-end">
            <Button onPress={onClose}>{t('upload.close')}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Admin → Roles (A2, T2.42): system and custom roles, their permissions and members; custom-role CRUD. */
export function AdminRolesPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const access = useAccess();
  const roles = useQuery({ queryKey: rolesQueryKey, queryFn: ({ signal }) => listRoles(signal), enabled: access.can('admin.roles') });
  const [dialog, setDialog] = useState<null | { kind: 'edit'; role: Role | null } | { kind: 'members' | 'delete'; role: Role }>(null);
  const remove = useMutation({
    mutationFn: (role: Role) => deleteRole(role.id),
    onSuccess: (_d, role) => toast({ tone: 'success', title: t('admin.roles.deleted', { name: role.name }) }),
    onError: (e, role) => toast({ tone: 'danger', title: t('admin.roles.deleteFailed', { name: role.name }), description: problemMessage(e, t) }),
    onSettled: () => qc.invalidateQueries({ queryKey: rolesQueryKey }),
  });

  const columns = useMemo<DataTableColumn<Role>[]>(
    () => [
      {
        id: 'name',
        header: t('admin.roles.columnName'),
        isRowHeader: true,
        sortValue: (r) => r.name,
        cell: (r) => (
          <span className="flex flex-col items-start">
            <span className="font-medium">
              {r.name}{' '}
              {r.system && (
                <StatusPill className="ms-1" icon="lock">
                  {t('admin.roles.system')}
                </StatusPill>
              )}
            </span>
            <span dir="ltr" className="text-xs text-muted font-mono">{r.key}</span>
          </span>
        ),
      },
      { id: 'description', header: t('admin.roles.columnDescription'), cell: (r) => <span className="text-fg">{r.description ?? '—'}</span> },
      {
        id: 'permissions',
        header: t('admin.roles.columnPermissions'),
        sortValue: (r) => r.permissions.length,
        cell: (r) => <span className="text-fg">{r.permissions.length ? r.permissions.map((p) => t(`permissionNames.${p.replace('.', '_')}`, { defaultValue: p })).join(', ') : '—'}</span>,
      },
      { id: 'members', header: t('admin.roles.columnMembers'), sortValue: (r) => r.userCount, align: 'end', cell: (r) => r.userCount },
      {
        id: 'actions',
        header: t('admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (r) => (
          <span className="flex gap-2 justify-end">
            <Button onPress={() => setDialog({ kind: 'members', role: r })} aria-label={t('admin.roles.membersFor', { name: r.name })}>
              <Icon name="users" />
              {t('admin.roles.members')}
            </Button>
            {!r.system && (
              <>
                <Button onPress={() => setDialog({ kind: 'edit', role: r })} aria-label={t('admin.roles.editRole', { name: r.name })}>
                  <Icon name="pencil" />
                  {t('admin.roles.edit')}
                </Button>
                <Button variant="danger" onPress={() => setDialog({ kind: 'delete', role: r })} aria-label={t('admin.roles.deleteRole', { name: r.name })}>
                  <Icon name="trash" />
                  {t('admin.roles.delete')}
                </Button>
              </>
            )}
          </span>
        ),
      },
    ],
    [t],
  );

  if (!access.isLoading && !access.can('admin.roles')) return <ForbiddenPage />;
  if (isApiError(roles.error) && roles.error.status === 403) return <ForbiddenPage />;

  return (
    <>
      <PageHeader
        title={t('admin.roles.title')}
        before={
          <div>
            <ZonePill zone="admin">{t('nav.admin')}</ZonePill>
          </div>
        }
        actions={
          <Button variant="primary" onPress={() => setDialog({ kind: 'edit', role: null })}>
            <Icon name="plus" />
            {t('admin.roles.new')}
          </Button>
        }
      />
      <p className="mt-0 text-fg">{t('admin.roles.intro')}</p>
      {roles.isPending ? (
        <Spinner label={t('admin.roles.loading')} />
      ) : roles.error ? (
        <p className="m-0 text-danger">{problemMessage(roles.error, t)}</p>
      ) : (
        <DataTable
          aria-label={t('admin.roles.title')}
          columns={columns}
          rows={roles.data.items}
          getRowId={(r) => r.id}
          getRowText={(r) => r.name}
          sortGroup={(r) => (r.system ? 0 : 1)}
          defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
        />
      )}
      {dialog?.kind === 'edit' && <RoleEditorDialog role={dialog.role} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'members' && <RoleMembersDialog role={dialog.role} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'delete' && (
        <AlertDialog
          isOpen
          destructive
          title={t('admin.roles.deleteTitle', { name: dialog.role.name })}
          confirmLabel={t('admin.roles.delete')}
          cancelLabel={t('items.cancel')}
          onOpenChange={(o) => !o && setDialog(null)}
          onConfirm={() => remove.mutate(dialog.role)}
        >
          {t('admin.roles.deleteBody', { count: dialog.role.userCount })}
        </AlertDialog>
      )}
    </>
  );
}
