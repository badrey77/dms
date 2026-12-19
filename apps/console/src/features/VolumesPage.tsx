import {
  getGetPlatformVolumeStatsQueryKey,
  getListPlatformVolumesQueryKey,
  useGetPlatformMaintenance,
  useGetPlatformVolumeStats,
  useUpdatePlatformVolume,
  type MaintenanceRunOutput,
  type VolumeStatsOutput,
} from '@dms/api-client';
import { Banner, Button, DataTable, EmptyState, Progress, Spinner, StatusPill, TextField, useToast, type DataTableColumn } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { PageTitle } from '../PageTitle';
import { formatBytes, formatDate } from '../lib/format';
import { problemMessage } from '../lib/problems';

const GB = 1024 ** 3;
const nf = new Intl.NumberFormat('en');

interface TenantRow {
  id: string;
  volume: string;
  slug: string;
  usedBytes: number;
  objectCount: number;
}
interface MaintRow {
  slug: string;
  gc: MaintenanceRunOutput | null;
  scrub: MaintenanceRunOutput | null;
}

const percent = (v: VolumeStatsOutput) => (v.fillRatio === null ? null : Math.round(v.fillRatio * 100));

function runText(r: MaintenanceRunOutput | null): string {
  if (!r) return 'Never run';
  const when = formatDate(r.startedAt);
  if (r.status === 'running') return `Running since ${when}`;
  if (r.status === 'error') return `Failed ${when}: ${r.error ?? 'error'}`;
  const deleted = (r.stats as { deleted?: number } | undefined)?.deleted;
  return deleted === undefined ? `OK ${when}` : `OK ${when}, ${deleted} deleted`;
}

/** Capacity of one volume in GB; an empty field clears the limit. */
function CapacityForm({ volume }: { volume: VolumeStatsOutput }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [value, setValue] = useState(volume.capacityBytes === null ? '' : String(Math.round((volume.capacityBytes / GB) * 100) / 100));
  const [error, setError] = useState<string | undefined>();
  const save = useUpdatePlatformVolume({
    mutation: {
      onSuccess: async () => {
        await Promise.all([qc.invalidateQueries({ queryKey: getGetPlatformVolumeStatsQueryKey() }), qc.invalidateQueries({ queryKey: getListPlatformVolumesQueryKey() })]);
        toast({ tone: 'success', title: `Capacity of ${volume.name} saved` });
      },
      onError: (e) => setError(problemMessage(e)),
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = value.trim().replace(',', '.');
    if (text !== '' && !(Number(text) >= 0 && Number.isFinite(Number(text)))) {
      setError('Enter a number of GB, or leave it empty for no limit.');
      return;
    }
    setError(undefined);
    save.mutate({ id: volume.volumeId, data: { capacityBytes: text === '' ? null : Math.round(Number(text) * GB) } });
  };
  return (
    <form onSubmit={submit} className="flex items-end gap-2" aria-label={`Capacity of ${volume.name}`}>
      <TextField label={`Capacity of ${volume.name} (GB)`} description="Empty = no limit" value={value} onChange={setValue} errorMessage={error} isInvalid={!!error} inputMode="decimal" />
      <Button type="submit" isDisabled={save.isPending} aria-label={`Save capacity of ${volume.name}`}>
        Save
      </Button>
    </form>
  );
}

/** Volumes (T10.24, T10.25): capacity, bytes and objects per volume and per tenant, and the last GC and scrub run per workspace. */
export function VolumesPage() {
  const stats = useGetPlatformVolumeStats({ query: { refetchInterval: 30_000 } });
  const maintenance = useGetPlatformMaintenance();

  const volumeColumns = useMemo<DataTableColumn<VolumeStatsOutput>[]>(
    () => [
      {
        id: 'name',
        header: 'Volume',
        isRowHeader: true,
        sortValue: (v) => v.name,
        cell: (v) => (
          <span className="flex flex-col items-start">
            <span className="font-medium">{v.name}</span>
            <span className="text-xs text-muted font-mono">{v.bucket}</span>
          </span>
        ),
      },
      { id: 'role', header: 'Role', sortValue: (v) => v.role, cell: (v) => <span className="capitalize">{v.role}</span> },
      { id: 'status', header: 'Status', sortValue: (v) => v.status, cell: (v) => <StatusPill tone={v.status === 'active' ? 'success' : 'neutral'}>{v.status}</StatusPill> },
      { id: 'used', header: 'Used', align: 'end', sortValue: (v) => v.usedBytes, cell: (v) => formatBytes(v.usedBytes) },
      {
        id: 'capacity',
        header: 'Capacity',
        align: 'end',
        sortValue: (v) => v.capacityBytes ?? -1,
        cell: (v) => {
          const p = percent(v);
          return v.capacityBytes === null ? (
            <span className="text-muted">No limit</span>
          ) : (
            <span className="flex flex-col items-end gap-1 min-w-32">
              <span>
                {formatBytes(v.capacityBytes)} ({p}% full)
              </span>
              <Progress label={`${v.name} fill`} value={Math.min(p ?? 0, 100)} valueLabel={`${p}%`} tone={(p ?? 0) >= 90 ? 'danger' : 'primary'} />
            </span>
          );
        },
      },
      { id: 'objects', header: 'Objects', align: 'end', sortValue: (v) => v.objectCount, cell: (v) => nf.format(v.objectCount) },
    ],
    [],
  );
  const tenantColumns = useMemo<DataTableColumn<TenantRow>[]>(
    () => [
      { id: 'tenant', header: 'Tenant', isRowHeader: true, sortValue: (r) => r.slug, cell: (r) => <span className="font-medium">{r.slug}</span> },
      { id: 'volume', header: 'Volume', sortValue: (r) => r.volume, cell: (r) => r.volume },
      { id: 'used', header: 'Used', align: 'end', sortValue: (r) => r.usedBytes, cell: (r) => formatBytes(r.usedBytes) },
      { id: 'objects', header: 'Objects', align: 'end', sortValue: (r) => r.objectCount, cell: (r) => nf.format(r.objectCount) },
    ],
    [],
  );
  const maintColumns = useMemo<DataTableColumn<MaintRow>[]>(
    () => [
      { id: 'tenant', header: 'Tenant', isRowHeader: true, sortValue: (r) => r.slug, cell: (r) => <span className="font-medium">{r.slug}</span> },
      { id: 'gc', header: 'Last garbage collection', cell: (r) => <StatusPill tone={r.gc?.status === 'error' ? 'danger' : r.gc ? 'success' : 'neutral'} className="normal-case">{runText(r.gc)}</StatusPill> },
      { id: 'scrub', header: 'Last scrub', cell: (r) => <StatusPill tone={r.scrub?.status === 'error' ? 'danger' : r.scrub ? 'success' : 'neutral'} className="normal-case">{runText(r.scrub)}</StatusPill> },
    ],
    [],
  );

  const tenantRows = useMemo<TenantRow[]>(
    () => (stats.data?.items ?? []).flatMap((v) => v.tenants.map((t) => ({ id: `${v.volumeId}:${t.tenantId}`, volume: v.name, slug: t.slug, usedBytes: t.usedBytes, objectCount: t.objectCount }))),
    [stats.data],
  );
  const maintRows = useMemo<MaintRow[]>(() => (maintenance.data?.items ?? []).map((m) => ({ slug: m.slug, gc: m.gc, scrub: m.scrub })), [maintenance.data]);

  return (
    <div className="flex flex-col gap-4">
      <PageTitle title="Volumes" />
      {stats.isPending ? (
        <Spinner label="Loading volumes" />
      ) : stats.error ? (
        <Banner tone="danger">{problemMessage(stats.error)}</Banner>
      ) : stats.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="folder" title="No volumes" description="Storage volumes appear here once the platform has created them." />
        </div>
      ) : (
        <>
          <p className="m-0 text-fg" role="status">
            {formatBytes(stats.data.totals.usedBytes)} in {nf.format(stats.data.totals.objectCount)} objects across {stats.data.items.length} volumes.
          </p>
          <DataTable aria-label="Volumes" columns={volumeColumns} rows={stats.data.items} getRowId={(v) => v.volumeId} getRowText={(v) => v.name} defaultSortDescriptor={{ column: 'name', direction: 'ascending' }} />
          <section aria-labelledby="sec-capacity" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
            <h2 id="sec-capacity" className="m-0 text-base font-semibold text-ink">
              Capacity
            </h2>
            <div className="flex flex-wrap gap-6">
              {stats.data.items.map((v) => (
                <CapacityForm key={`${v.volumeId}:${v.capacityBytes}`} volume={v} />
              ))}
            </div>
          </section>
          <section aria-labelledby="sec-tenants" className="flex flex-col gap-2">
            <h2 id="sec-tenants" className="m-0 text-base font-semibold text-ink">
              Per tenant
            </h2>
            <DataTable aria-label="Usage per tenant" columns={tenantColumns} rows={tenantRows} getRowId={(r) => r.id} getRowText={(r) => `${r.slug} ${r.volume}`} defaultSortDescriptor={{ column: 'tenant', direction: 'ascending' }} />
          </section>
        </>
      )}
      <section aria-labelledby="sec-maint" className="flex flex-col gap-2">
        <h2 id="sec-maint" className="m-0 text-base font-semibold text-ink">
          Maintenance
        </h2>
        {maintenance.isPending ? (
          <Spinner label="Loading maintenance runs" />
        ) : maintenance.error ? (
          <Banner tone="danger">{problemMessage(maintenance.error)}</Banner>
        ) : (
          <DataTable aria-label="Maintenance runs" columns={maintColumns} rows={maintRows} getRowId={(r) => r.slug} getRowText={(r) => r.slug} defaultSortDescriptor={{ column: 'tenant', direction: 'ascending' }} />
        )}
      </section>
    </div>
  );
}
