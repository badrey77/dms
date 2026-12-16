import { useListPlatformTenants, type PlatformTenant } from '@dms/api-client';
import { Banner, DataTable, EmptyState, Icon, Link, Button, Spinner, type DataTableColumn } from '@dms/ui';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { PageTitle } from '../PageTitle';
import { formatBytes, formatDate } from '../lib/format';
import { problemMessage } from '../lib/problems';
import { CreateTenantDialog } from './CreateTenantDialog';
import { TenantStatusPill } from './status';

/** Tenants list: status, plan and storage used; polls while a tenant is still provisioning. */
export function TenantsPage() {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const tenants = useListPlatformTenants({
    query: { refetchInterval: (q) => (q.state.data?.items.some((t) => t.status === 'provisioning') ? 2000 : false) },
  });
  const columns = useMemo<DataTableColumn<PlatformTenant>[]>(
    () => [
      {
        id: 'name',
        header: 'Tenant',
        isRowHeader: true,
        sortValue: (t) => t.name,
        cell: (t) => (
          <span className="flex flex-col items-start">
            <Link href={`/tenants/${t.id}`} className="font-medium">
              {t.name}
            </Link>
            <span className="text-xs text-muted font-mono">{t.domain}</span>
          </span>
        ),
      },
      { id: 'status', header: 'Status', sortValue: (t) => t.status, cell: (t) => <TenantStatusPill status={t.status} /> },
      { id: 'plan', header: 'Plan', sortValue: (t) => t.plan, cell: (t) => <span className="capitalize">{t.plan}</span> },
      { id: 'storage', header: 'Storage used', align: 'end', sortValue: (t) => t.storageUsedBytes, cell: (t) => formatBytes(t.storageUsedBytes) },
      { id: 'created', header: 'Created', sortValue: (t) => t.createdAt, cell: (t) => formatDate(t.createdAt, false) },
    ],
    [],
  );
  return (
    <div className="flex flex-col gap-3">
      <PageTitle
        title="Tenants"
        actions={
          <Button variant="primary" onPress={() => setCreating(true)}>
            <Icon name="plus" />
            New tenant
          </Button>
        }
      />
      {tenants.isPending ? (
        <Spinner label="Loading tenants" />
      ) : tenants.error ? (
        <Banner tone="danger">{problemMessage(tenants.error)}</Banner>
      ) : tenants.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="building" title="No tenants yet" description="Create the first workspace to get started." />
        </div>
      ) : (
        <DataTable
          aria-label="Tenants"
          columns={columns}
          rows={tenants.data.items}
          getRowId={(t) => t.id}
          getRowText={(t) => t.name}
          onRowAction={(id) => void navigate(`/tenants/${id}`)}
          defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
        />
      )}
      {creating && <CreateTenantDialog onClose={() => setCreating(false)} />}
    </div>
  );
}
