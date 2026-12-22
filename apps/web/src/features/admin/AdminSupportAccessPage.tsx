import {
  getListSupportAccessQueryKey,
  useApproveSupportAccess,
  useDenySupportAccess,
  useListSupportAccess,
  useRevokeTenantSupportAccess,
  type SupportGrant,
} from '@dms/api-client';
import { AlertDialog, Banner, Button, DataTable, Dialog, EmptyState, Select, Option, Spinner, StatusPill, useToast, type DataTableColumn, type PillTone } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { intlLocale } from '../../app/i18n';

const DURATIONS = [60, 240, 1440, 10_080] as const;
const TONE: Record<SupportGrant['status'], PillTone> = { requested: 'warning', approved: 'success', denied: 'neutral', revoked: 'neutral', expired: 'neutral' };

function ApproveDialog({ grant, onClose }: { grant: SupportGrant; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [minutes, setMinutes] = useState<number>(60);
  const approve = useApproveSupportAccess({
    mutation: {
      onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: getListSupportAccessQueryKey() });
        toast({ tone: 'success', title: t('support.approved', { name: grant.requestedByName }) });
        onClose();
      },
    },
  });
  return (
    <Dialog title={t('support.approveTitle', { name: grant.requestedByName })} isOpen onOpenChange={(o) => !o && onClose()}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          approve.mutate({ gid: grant.id, data: { durationMinutes: minutes } });
        }}
      >
        <p className="m-0 text-sm">{t('support.approveBody', { reason: grant.reason })}</p>
        <Select label={t('support.duration')} selectedKey={String(minutes)} onSelectionChange={(k) => k && setMinutes(Number(k))}>
          {DURATIONS.map((d) => (
            <Option key={d} id={String(d)} textValue={t(`support.durations.${d}`)}>
              {t(`support.durations.${d}`)}
            </Option>
          ))}
        </Select>
        {approve.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(approve.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={approve.isPending}>
            {t('support.approve')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Admin → Support access (T7.41): a platform operator asks to browse the workspace read-only; approve (time-boxed), deny, revoke. */
export function AdminSupportAccessPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.tenant');
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useListSupportAccess({ query: { enabled: allowed || access.isLoading } });
  const [approving, setApproving] = useState<SupportGrant | null>(null);
  const [confirm, setConfirm] = useState<{ grant: SupportGrant; action: 'deny' | 'revoke' } | null>(null);
  const done = async (message: string) => {
    await qc.invalidateQueries({ queryKey: getListSupportAccessQueryKey() });
    toast({ tone: 'success', title: message });
  };
  const fail = (e: unknown) => toast({ tone: 'danger', title: t('support.failed'), description: problemMessage(e, t) });
  const deny = useDenySupportAccess({ mutation: { onSuccess: () => done(t('support.denied')), onError: fail } });
  const revoke = useRevokeTenantSupportAccess({ mutation: { onSuccess: () => done(t('support.revoked')), onError: fail } });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);
  const when = (iso: string | null | undefined) => (iso ? date.format(new Date(iso)) : t('app.none'));

  const columns = useMemo<DataTableColumn<SupportGrant>[]>(
    () => [
      { id: 'who', header: t('support.columnOperator'), isRowHeader: true, cell: (g) => g.requestedByName },
      { id: 'reason', header: t('support.columnReason'), cell: (g) => g.reason },
      { id: 'requested', header: t('support.columnRequested'), sortValue: (g) => g.requestedAt, cell: (g) => when(g.requestedAt) },
      { id: 'status', header: t('support.columnStatus'), cell: (g) => <StatusPill tone={TONE[g.status]}>{t(`support.status.${g.status}`)}</StatusPill> },
      { id: 'expires', header: t('support.columnExpires'), cell: (g) => (g.status === 'approved' ? when(g.expiresAt) : t('app.none')) },
      {
        id: 'actions',
        header: t('support.columnActions'),
        hideHeader: true,
        cell: (g) => (
          <span className="flex gap-2">
            {g.status === 'requested' && (
              <>
                <Button variant="primary" onPress={() => setApproving(g)} aria-label={t('support.approveFor', { name: g.requestedByName })}>
                  {t('support.approve')}
                </Button>
                <Button onPress={() => setConfirm({ grant: g, action: 'deny' })} aria-label={t('support.denyFor', { name: g.requestedByName })}>
                  {t('support.deny')}
                </Button>
              </>
            )}
            {g.status === 'approved' && (
              <Button variant="danger" onPress={() => setConfirm({ grant: g, action: 'revoke' })} aria-label={t('support.revokeFor', { name: g.requestedByName })}>
                {t('support.revoke')}
              </Button>
            )}
          </span>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, date],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  const items = list.data?.items ?? [];
  const pending = items.filter((g) => g.status === 'requested').length;
  return (
    <div className="flex flex-col gap-3">
      <PageHeader title={t('support.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('support.intro')}</p>
      {pending > 0 && <Banner tone="warning">{t('support.pending', { count: pending })}</Banner>}
      {list.isPending || access.isLoading ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="lock" title={t('support.empty')} description={t('support.emptyBody')} />
        </div>
      ) : (
        <DataTable aria-label={t('support.title')} columns={columns} rows={items} getRowId={(g) => g.id} getRowText={(g) => g.requestedByName} defaultSortDescriptor={{ column: 'requested', direction: 'descending' }} />
      )}
      {approving && <ApproveDialog grant={approving} onClose={() => setApproving(null)} />}
      {confirm && (
        <AlertDialog
          title={t(confirm.action === 'deny' ? 'support.denyTitle' : 'support.revokeTitle', { name: confirm.grant.requestedByName })}
          isOpen
          onOpenChange={(o) => !o && setConfirm(null)}
          confirmLabel={t(confirm.action === 'deny' ? 'support.deny' : 'support.revoke')}
          cancelLabel={t('items.cancel')}
          destructive
          onConfirm={() => (confirm.action === 'deny' ? deny : revoke).mutate({ gid: confirm.grant.id })}
        >
          {t(confirm.action === 'deny' ? 'support.denyBody' : 'support.revokeBody')}
        </AlertDialog>
      )}
    </div>
  );
}
