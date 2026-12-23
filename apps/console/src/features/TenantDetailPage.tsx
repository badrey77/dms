import {
  getGetPlatformTenantQueryKey,
  getListPlatformTenantsQueryKey,
  getListSupportGrantsQueryKey,
  useGetPlatformTenant,
  useGetPlatformTenantUsage,
  useListPlans,
  useListPlatformTenantVolumes,
  useListSupportGrants,
  useReactivatePlatformTenant,
  useRequestSupportAccess,
  useRetryPlatformTenantProvisioning,
  useRevokeSupportAccess,
  useSuspendPlatformTenant,
  useUpdatePlatformTenant,
  type PlatformTenantDetail,
  type SupportGrant,
  type UsageMeterOutput,
} from '@dms/api-client';
import { AlertDialog, Banner, Breadcrumbs, Button, DataTable, Dialog, KeyValueList, Option, Progress, Select, Spinner, StatusPill, TextAreaField, useToast, type DataTableColumn, type PillTone } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useParams } from 'react-router';
import { PageTitle } from '../PageTitle';
import { formatBytes, formatDate } from '../lib/format';
import { problemMessage } from '../lib/problems';
import { QuotaForm } from './QuotaForm';
import { TenantStatusPill } from './status';
import { UsageChart } from './UsageChart';

const METRIC: Record<UsageMeterOutput['metric'], string> = {
  storageBytes: 'Storage',
  documents: 'Documents',
  users: 'Users',
  ocrPagesPerMonth: 'OCR pages this month',
};
const GRANT_TONE: Record<SupportGrant['status'], PillTone> = { requested: 'warning', approved: 'success', denied: 'neutral', revoked: 'neutral', expired: 'neutral' };

/** A dialog asking for a reason (suspend, support access). */
function ReasonDialog({ title, intro, confirm, pending, error, onSubmit, onClose }: { title: string; intro: string; confirm: string; pending: boolean; error: unknown; onSubmit: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [invalid, setInvalid] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return setInvalid(true);
    onSubmit(reason.trim());
  };
  return (
    <Dialog title={title} isOpen onOpenChange={(o) => !o && onClose()}>
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <p className="m-0 text-sm">{intro}</p>
        <TextAreaField label="Reason" value={reason} onChange={(v) => (setReason(v), setInvalid(false))} isRequired isInvalid={invalid} errorMessage={invalid ? 'A reason is required: it is recorded in the audit logs.' : undefined} rows={3} />
        {!!error && (
          <Banner tone="danger" role="alert">
            {problemMessage(error)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" isPending={pending}>
            {confirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function PlanSelect({ tenant }: { tenant: PlatformTenantDetail }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const plans = useListPlans();
  const [plan, setPlan] = useState(tenant.plan);
  const update = useUpdatePlatformTenant({
    mutation: {
      onSuccess: async () => {
        await Promise.all([qc.invalidateQueries({ queryKey: getGetPlatformTenantQueryKey(tenant.id) }), qc.invalidateQueries({ queryKey: getListPlatformTenantsQueryKey() })]);
        toast({ tone: 'success', title: `Plan of ${tenant.name} changed` });
      },
      onError: (e) => toast({ tone: 'danger', title: 'The plan could not be changed', description: problemMessage(e) }),
    },
  });
  return (
    <div className="flex items-end gap-2">
      <Select label="Plan" selectedKey={plan} onSelectionChange={(k) => k && setPlan(String(k))} items={plans.data?.items.map((p) => ({ id: p.id, name: p.name })) ?? [{ id: tenant.plan, name: tenant.plan }]}>
        {(p) => (
          <Option id={p.id} textValue={p.name}>
            {p.name}
          </Option>
        )}
      </Select>
      <Button isDisabled={plan === tenant.plan} isPending={update.isPending} onPress={() => update.mutate({ id: tenant.id, data: { plan } })}>
        Change plan
      </Button>
    </div>
  );
}

function SupportSection({ tenant }: { tenant: PlatformTenantDetail }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const grants = useListSupportGrants();
  const [asking, setAsking] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: getListSupportGrantsQueryKey() });
  const request = useRequestSupportAccess({
    mutation: {
      onSuccess: async () => {
        await refresh();
        setAsking(false);
        toast({ tone: 'success', title: `Support access requested from ${tenant.name}`, description: 'A tenant administrator must approve it.' });
      },
    },
  });
  const revoke = useRevokeSupportAccess({ mutation: { onSuccess: async () => (await refresh(), toast({ tone: 'success', title: 'Support access revoked' })), onError: (e) => toast({ tone: 'danger', title: 'Could not revoke', description: problemMessage(e) }) } });
  const mine = (grants.data?.items ?? []).filter((g) => g.tenantId === tenant.id);
  const columns = useMemo<DataTableColumn<SupportGrant>[]>(
    () => [
      { id: 'requested', header: 'Requested', isRowHeader: true, sortValue: (g) => g.requestedAt, cell: (g) => formatDate(g.requestedAt) },
      { id: 'reason', header: 'Reason', cell: (g) => g.reason },
      { id: 'status', header: 'Status', cell: (g) => <StatusPill tone={GRANT_TONE[g.status]}>{g.status[0]!.toUpperCase() + g.status.slice(1)}</StatusPill> },
      { id: 'expires', header: 'Expires', cell: (g) => (g.status === 'approved' ? formatDate(g.expiresAt) : '—') },
      {
        id: 'actions',
        header: 'Actions',
        hideHeader: true,
        cell: (g) =>
          g.status === 'approved' || g.status === 'requested' ? (
            <Button variant="danger" isPending={revoke.isPending && revoke.variables?.gid === g.id} onPress={() => revoke.mutate({ gid: g.id })} aria-label={`${g.status === 'requested' ? 'Withdraw' : 'Revoke'} the request “${g.reason}”`}>
              {g.status === 'requested' ? 'Withdraw' : 'Revoke'}
            </Button>
          ) : null,
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revoke.isPending, revoke.variables],
  );
  const approved = mine.find((g) => g.status === 'approved');
  return (
    <section aria-labelledby="sec-support" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <h2 id="sec-support" className="m-0 text-base font-semibold text-ink">
          Support access
        </h2>
        <Button className="ms-auto" onPress={() => setAsking(true)} isDisabled={tenant.status !== 'active'}>
          Request support access
        </Button>
      </div>
      <p className="m-0 text-sm text-fg">Read-only access to the workspace, only after one of its administrators approves, for a limited time. Both audit logs record it.</p>
      {approved && (
        <Banner tone="info">
          Access approved until {formatDate(approved.expiresAt)}. Your operator token is accepted read-only (GET) on the API of{' '}
          <code>{`${tenant.domain}${window.location.port ? `:${window.location.port}` : ''}`}</code> (<code>Authorization: Bearer</code>); there is no browser sign-in for operators on a workspace.
        </Banner>
      )}
      {grants.isPending ? <Spinner label="Loading support grants" /> : mine.length === 0 ? <p className="m-0 text-sm text-muted">No support access requested yet.</p> : <DataTable aria-label="Support access requests" columns={columns} rows={mine} getRowId={(g) => g.id} getRowText={(g) => g.reason} defaultSortDescriptor={{ column: 'requested', direction: 'descending' }} />}
      {asking && (
        <ReasonDialog
          title={`Request support access to ${tenant.name}`}
          intro="Tell the workspace administrators why you need to look. They approve it and choose how long it lasts."
          confirm="Send request"
          pending={request.isPending}
          error={request.error}
          onSubmit={(reason) => request.mutate({ id: tenant.id, data: { reason } })}
          onClose={() => setAsking(false)}
        />
      )}
    </section>
  );
}

function VolumesSection({ id }: { id: string }) {
  const volumes = useListPlatformTenantVolumes(id);
  return (
    <section aria-labelledby="sec-volumes" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-2">
      <h2 id="sec-volumes" className="m-0 text-base font-semibold text-ink">
        Storage volumes
      </h2>
      {volumes.isPending ? (
        <Spinner label="Loading volumes" />
      ) : volumes.error ? (
        <Banner tone="danger">{problemMessage(volumes.error)}</Banner>
      ) : volumes.data.items.length === 0 ? (
        <p className="m-0 text-sm text-muted">No volume is assigned: the platform defaults apply.</p>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-col gap-1 text-sm">
          {volumes.data.items.map((v) => (
            <li key={v.role}>
              <span className="label-mono text-muted me-2">{v.role}</span>
              <span className="font-medium text-ink">{v.volume.name}</span> <span className="font-mono text-xs text-muted">{v.volume.bucket}/{v.volume.prefix}</span>
              {v.volume.isDefault && <span className="text-xs text-muted"> · default</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function UsageSection({ tenant }: { tenant: PlatformTenantDetail }) {
  const history = useGetPlatformTenantUsage(tenant.id);
  const days = history.data?.items ?? [];
  return (
    <section aria-labelledby="sec-usage" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-4">
      <h2 id="sec-usage" className="m-0 text-base font-semibold text-ink">
        Usage
      </h2>
      <ul className="m-0 p-0 list-none grid gap-4 sm:grid-cols-2">
        {tenant.usage.meters.map((m) => (
          <li key={m.metric}>
            <Progress
              label={METRIC[m.metric]}
              value={m.limit === null ? 0 : Math.min(100, (m.ratio ?? 0) * 100)}
              valueLabel={m.limit === null ? `${m.metric === 'storageBytes' ? formatBytes(m.used) : m.used} (no limit)` : m.metric === 'storageBytes' ? `${formatBytes(m.used)} of ${formatBytes(m.limit)}` : `${m.used} of ${m.limit}`}
              tone={m.exceeded || m.warning ? 'danger' : 'primary'}
            />
          </li>
        ))}
      </ul>
      {history.isPending ? (
        <Spinner label="Loading usage history" />
      ) : history.error ? (
        <Banner tone="danger">{problemMessage(history.error)}</Banner>
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          <UsageChart title="Storage, last 30 days" points={days.map((d) => ({ day: d.day, value: d.storageBytes }))} format={(v) => formatBytes(v)} />
          <UsageChart title="Active users per day" points={days.map((d) => ({ day: d.day, value: d.activeUsers }))} format={(v) => String(v)} />
          <UsageChart title="API calls per day" points={days.map((d) => ({ day: d.day, value: d.apiCalls }))} format={(v) => new Intl.NumberFormat('en').format(v)} />
        </div>
      )}
    </section>
  );
}

/** Tenant detail (T7.40): status, plan, quota overrides, usage, volumes, support access, and the lifecycle actions. */
export function TenantDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const { toast } = useToast();
  const tenant = useGetPlatformTenant(id, { query: { refetchInterval: (q) => (q.state.data?.status === 'provisioning' ? 1500 : false) } });
  const [suspending, setSuspending] = useState(false);
  const [reactivating, setReactivating] = useState(false);
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: getGetPlatformTenantQueryKey(id) }), qc.invalidateQueries({ queryKey: getListPlatformTenantsQueryKey() })]);
  const suspend = useSuspendPlatformTenant({
    mutation: {
      onSuccess: async () => {
        await refresh();
        setSuspending(false);
        toast({ tone: 'success', title: 'Workspace suspended', description: 'Its users are signed out and every call answers 403.' });
      },
    },
  });
  const reactivate = useReactivatePlatformTenant({
    mutation: { onSuccess: async () => (await refresh(), toast({ tone: 'success', title: 'Workspace reactivated' })), onError: (e) => toast({ tone: 'danger', title: 'Could not reactivate', description: problemMessage(e) }) },
  });
  const retry = useRetryPlatformTenantProvisioning({
    mutation: { onSuccess: async () => (await refresh(), toast({ tone: 'success', title: 'Provisioning restarted' })), onError: (e) => toast({ tone: 'danger', title: 'Could not retry', description: problemMessage(e) }) },
  });

  const t = tenant.data;
  const origin = t ? `http://${t.domain}${window.location.port ? `:${window.location.port}` : ''}` : '';
  return (
    <div className="flex flex-col gap-4">
      <PageTitle
        title={t?.name ?? 'Tenant'}
        before={<Breadcrumbs items={[{ id: 'tenants', label: 'Tenants', href: '/tenants' }, { id: 'tenant', label: t?.name ?? '…' }]} />}
        actions={
          t && (
            <>
              {t.status === 'active' && (
                <Button variant="danger" onPress={() => setSuspending(true)}>
                  Suspend
                </Button>
              )}
              {t.status === 'suspended' && (
                <Button variant="primary" onPress={() => setReactivating(true)}>
                  Reactivate
                </Button>
              )}
              {t.status === 'failed' && (
                <Button variant="primary" isPending={retry.isPending} onPress={() => retry.mutate({ id })}>
                  Retry provisioning
                </Button>
              )}
            </>
          )
        }
      />
      {tenant.isPending ? (
        <Spinner label="Loading tenant" />
      ) : tenant.error || !t ? (
        <Banner tone="danger">{problemMessage(tenant.error)}</Banner>
      ) : (
        <>
          {t.status === 'suspended' && (
            <Banner tone="warning" title="Suspended">
              Since {formatDate(t.suspendedAt)}{t.suspendedReason ? `: ${t.suspendedReason}` : ''}. Its users cannot sign in and background jobs are deferred.
            </Banner>
          )}
          {t.status === 'failed' && (
            <Banner tone="danger" title="Provisioning failed" role="alert">
              {t.provisioning.error ?? 'Unknown error'}. {t.provisioning.attempts} attempt{t.provisioning.attempts === 1 ? '' : 's'} so far; completed steps are kept when you retry.
            </Banner>
          )}
          {t.status === 'provisioning' && (
            <Banner tone="info" title="Provisioning">
              Creating the workspace (step {Math.min(t.provisioning.steps.length + 1, 6)} of 6). This page updates by itself.
            </Banner>
          )}
          <section aria-labelledby="sec-overview" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-4">
            <h2 id="sec-overview" className="m-0 text-base font-semibold text-ink">
              Overview
            </h2>
            <KeyValueList
              items={[
                { key: 'status', label: 'Status', value: <TenantStatusPill status={t.status} /> },
                { key: 'slug', label: 'Slug', value: <span className="font-mono">{t.slug}</span> },
                { key: 'domain', label: 'Domain', value: t.status === 'active' ? <a href={origin}>{t.domain}</a> : t.domain },
                { key: 'admin', label: 'First administrator', value: t.adminEmail ?? '—' },
                { key: 'created', label: 'Created', value: formatDate(t.createdAt) },
                { key: 'storage', label: 'Storage used', value: formatBytes(t.storageUsedBytes) },
                { key: 'steps', label: 'Provisioning', value: `${t.provisioning.steps.length} of 6 steps done (${t.provisioning.attempts} attempt${t.provisioning.attempts === 1 ? '' : 's'})` },
              ]}
            />
            <PlanSelect key={t.plan} tenant={t} />
          </section>
          <section aria-labelledby="sec-quota" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
            <h2 id="sec-quota" className="m-0 text-base font-semibold text-ink">
              Quota
            </h2>
            <p className="m-0 text-sm text-fg">Limits of the {t.plan} plan. Fill a field to override it for this tenant; leave it empty to follow the plan.</p>
            <QuotaForm key={JSON.stringify(t.overrides) + t.plan} tenant={t} />
          </section>
          <UsageSection tenant={t} />
          <VolumesSection id={id} />
          <SupportSection tenant={t} />
          {suspending && (
            <ReasonDialog
              title={`Suspend ${t.name}`}
              intro="Users are signed out at once and every call is refused until you reactivate the workspace. Documents are kept."
              confirm="Suspend workspace"
              pending={suspend.isPending}
              error={suspend.error}
              onSubmit={(reason) => suspend.mutate({ id, data: { reason } })}
              onClose={() => setSuspending(false)}
            />
          )}
          {reactivating && (
            <AlertDialog title={`Reactivate ${t.name}?`} isOpen onOpenChange={(o) => !o && setReactivating(false)} confirmLabel="Reactivate" cancelLabel="Cancel" onConfirm={() => reactivate.mutate({ id })}>
              Users can sign in again and deferred background jobs resume.
            </AlertDialog>
          )}
        </>
      )}
    </div>
  );
}
