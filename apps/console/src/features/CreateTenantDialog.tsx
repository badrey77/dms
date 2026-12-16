import { ApiError, getListPlatformTenantsQueryKey, useCreatePlatformTenant, useGetPlatformTenant, useListPlans } from '@dms/api-client';
import { Banner, Button, Dialog, LinkButton, Option, Select, Spinner, TextField } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { slugify } from '../lib/format';
import { problemMessage } from '../lib/problems';
import { TenantStatusPill } from './status';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/;

/** After the 202: follows the provisioning job (polls the tenant) until Active or Failed. */
function Progress({ id, onDone }: { id: string; onDone: () => void }) {
  const tenant = useGetPlatformTenant(id, { query: { refetchInterval: (q) => (q.state.data?.status === 'provisioning' ? 1000 : false) } });
  const t = tenant.data;
  return (
    <div className="flex flex-col gap-4" aria-live="polite">
      {!t ? (
        <Spinner label="Starting" />
      ) : (
        <>
          <p className="m-0 flex items-center gap-2">
            <span className="font-semibold text-ink">{t.name}</span> <TenantStatusPill status={t.status} />
          </p>
          {t.status === 'provisioning' && (
            <p className="m-0 text-sm text-fg">
              Creating the workspace… step {Math.min(t.provisioning.steps.length + 1, 6)} of 6 (attempt {t.provisioning.attempts}).
            </p>
          )}
          {t.status === 'active' && (
            <Banner tone="success">
              The workspace is ready at <a href={`http://${t.domain}${window.location.port ? `:${window.location.port}` : ''}`}>{t.domain}</a>. Its first administrator{t.adminEmail ? ` (${t.adminEmail})` : ''} received an e-mail to set a password.
            </Banner>
          )}
          {t.status === 'failed' && (
            <Banner tone="danger" role="alert">
              Provisioning failed: {t.provisioning.error ?? 'unknown error'}. Open the tenant to retry.
            </Banner>
          )}
        </>
      )}
      <div className="flex justify-end gap-2">
        {t && t.status !== 'provisioning' && (
          <LinkButton href={`/tenants/${id}`} variant="primary" onPress={onDone}>
            Open tenant
          </LinkButton>
        )}
        <Button onPress={onDone}>Close</Button>
      </div>
    </div>
  );
}

/** New tenant (D-39): slug, name, plan and first administrator; then Provisioning → Active. */
export function CreateTenantDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const plans = useListPlans();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [plan, setPlan] = useState('trial');
  const [email, setEmail] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [createdId, setCreatedId] = useState<string | null>(null);
  const create = useCreatePlatformTenant({
    mutation: {
      onSuccess: async (t) => {
        setCreatedId(t.id);
        await qc.invalidateQueries({ queryKey: getListPlatformTenantsQueryKey() });
      },
      onError: (e) => {
        if (e instanceof ApiError && e.code === 'SLUG_TAKEN') setErrors({ slug: problemMessage(e) });
      },
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = 'Enter the workspace name.';
    if (!SLUG_RE.test(slug)) next.slug = 'Use 2 to 31 lowercase letters, digits or dashes, starting with a letter.';
    if (!EMAIL_RE.test(email.trim())) next.email = 'Enter a valid e-mail address.';
    setErrors(next);
    if (Object.keys(next).length === 0) create.mutate({ data: { slug, name: name.trim(), plan, adminEmail: email.trim() } });
  };
  const err = (k: string) => (errors[k] ? { isInvalid: true, errorMessage: errors[k] } : {});

  return (
    <Dialog title={createdId ? 'Creating the workspace' : 'New tenant'} isOpen onOpenChange={(o) => !o && onClose()} isDismissable={!create.isPending}>
      {createdId ? (
        <Progress id={createdId} onDone={onClose} />
      ) : (
        <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
          <TextField
            label="Name"
            value={name}
            onChange={(v) => {
              setName(v);
              setErrors((x) => ({ ...x, name: '' }));
              if (!slugTouched) setSlug(slugify(v));
            }}
            isRequired
            {...err('name')}
          />
          <TextField
            label="Slug"
            description="The workspace address: <slug>.localhost. Cannot be changed later."
            value={slug}
            onChange={(v) => {
              setSlug(v);
              setSlugTouched(true);
              setErrors((x) => ({ ...x, slug: '' }));
            }}
            isRequired
            {...err('slug')}
          />
          <Select label="Plan" selectedKey={plan} onSelectionChange={(k) => k && setPlan(String(k))} items={plans.data?.items.map((p) => ({ id: p.id, name: p.name })) ?? [{ id: 'trial', name: 'Trial' }]}>
            {(p) => (
              <Option id={p.id} textValue={p.name}>
                {p.name}
              </Option>
            )}
          </Select>
          <TextField
            label="First administrator e-mail"
            type="email"
            description="Receives the invitation to set a password and enrol TOTP."
            value={email}
            onChange={(v) => {
              setEmail(v);
              setErrors((x) => ({ ...x, email: '' }));
            }}
            isRequired
            {...err('email')}
          />
          {create.error && !(create.error instanceof ApiError && create.error.code === 'SLUG_TAKEN') && (
            <Banner tone="danger" role="alert">
              {problemMessage(create.error)}
            </Banner>
          )}
          <div className="flex justify-end gap-2">
            <Button onPress={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" isPending={create.isPending}>
              Create tenant
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
