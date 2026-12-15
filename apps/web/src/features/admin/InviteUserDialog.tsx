import { ApiError, groupOptionsQueryKey, inviteUser, listGroupOptions, listRoles, rolesQueryKey } from '@dms/api-client';
import { Banner, Button, Checkbox, Dialog, Spinner, TextField, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toggle(set: Set<string>, id: string, on: boolean): Set<string> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/**
 * Admin → Users → Invite user (T5.44): email, display name, roles and groups; `POST /users/invitations`. The
 * server creates the account in the tenant's identity provider and emails a "set your password" link; the user is
 * listed at once (status Invited) so access can be granted before the first sign-in. 409 = the email exists.
 */
export function InviteUserDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const roles = useQuery({ queryKey: rolesQueryKey, queryFn: ({ signal }) => listRoles(signal) });
  const groups = useQuery({ queryKey: groupOptionsQueryKey, queryFn: ({ signal }) => listGroupOptions(signal) });
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [roleIds, setRoleIds] = useState<Set<string>>(new Set());
  const [groupIds, setGroupIds] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<{ email?: string; name?: string }>({});

  const invite = useMutation({
    mutationFn: () => inviteUser({ email: email.trim(), displayName: name.trim(), roleIds: [...roleIds], groupIds: [...groupIds] }),
    onSuccess: async (u) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/users'] });
      toast({ tone: 'success', title: t('admin.invite.sent', { name: u.displayName, email: u.email }) });
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) setErrors({ email: t('admin.invite.exists') });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    if (!EMAIL_RE.test(email.trim())) next.email = t('admin.invite.emailInvalid');
    if (!name.trim()) next.name = t('admin.invite.nameRequired');
    setErrors(next);
    if (!next.email && !next.name) invite.mutate();
  };

  return (
    <Dialog title={t('admin.invite.title')} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <TextField
          label={t('admin.invite.email')}
          type="email"
          value={email}
          onChange={(v) => {
            setEmail(v);
            setErrors((x) => ({ ...x, email: undefined }));
          }}
          isRequired
          isInvalid={!!errors.email}
          errorMessage={errors.email}
        />
        <TextField
          label={t('admin.invite.name')}
          value={name}
          onChange={(v) => {
            setName(v);
            setErrors((x) => ({ ...x, name: undefined }));
          }}
          isRequired
          isInvalid={!!errors.name}
          errorMessage={errors.name}
        />
        {roles.isPending || groups.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <fieldset className="m-0 p-0 border-0 flex flex-col gap-1">
              <legend className="text-sm font-semibold text-ink mb-2">{t('admin.invite.roles')}</legend>
              {roles.data?.items.map((r) => (
                <Checkbox key={r.id} isSelected={roleIds.has(r.id)} onChange={(on) => setRoleIds((s) => toggle(s, r.id, on))}>
                  {r.name}
                </Checkbox>
              ))}
              <p className="m-0 text-xs text-muted">{t('admin.invite.rolesHint')}</p>
            </fieldset>
            <fieldset className="m-0 p-0 border-0 flex flex-col gap-1">
              <legend className="text-sm font-semibold text-ink mb-2">{t('admin.invite.groups')}</legend>
              {groups.error ? (
                <p className="m-0 text-sm text-danger">{problemMessage(groups.error, t)}</p>
              ) : (
                groups.data?.items.map((g) => (
                  <Checkbox key={g.id} isSelected={groupIds.has(g.id)} onChange={(on) => setGroupIds((s) => toggle(s, g.id, on))}>
                    {g.name}
                  </Checkbox>
                ))
              )}
            </fieldset>
          </div>
        )}
        <p className="m-0 text-sm text-fg">{t('admin.invite.emailHint')}</p>
        {invite.error && !(invite.error instanceof ApiError && invite.error.status === 409) && (
          <Banner tone="danger" role="alert">
            {problemMessage(invite.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={invite.isPending}>
            {t('admin.invite.send')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
