import { useListPlatformAudit, type AuditEvent } from '@dms/api-client';
import { Banner, DataTable, EmptyState, Spinner, type DataTableColumn } from '@dms/ui';
import { useMemo } from 'react';
import { PageTitle } from '../PageTitle';
import { formatDate } from '../lib/format';
import { problemMessage } from '../lib/problems';

/** Platform audit log (every mutating platform call, newest first). */
export function AuditPage() {
  const audit = useListPlatformAudit({ limit: 100 });
  const columns = useMemo<DataTableColumn<AuditEvent>[]>(
    () => [
      { id: 'at', header: 'When', isRowHeader: true, sortValue: (e) => e.occurredAt, cell: (e) => formatDate(e.occurredAt) },
      { id: 'action', header: 'Action', sortValue: (e) => e.action, cell: (e) => <span className="font-mono text-xs">{e.action}</span> },
      { id: 'actor', header: 'Operator', cell: (e) => e.actor.displayName ?? e.actor.id ?? '—' },
      {
        id: 'details',
        header: 'Details',
        cell: (e) => <span className="text-xs text-muted">{Object.entries(e.details ?? {}).map(([k, v]) => `${k}: ${String(v)}`).join(' · ')}</span>,
      },
    ],
    [],
  );
  return (
    <div className="flex flex-col gap-3">
      <PageTitle title="Platform audit" />
      <p className="m-0 text-sm text-fg max-w-3xl">Every change made through the console or the platform API: who, what and when.</p>
      {audit.isPending ? (
        <Spinner label="Loading the audit log" />
      ) : audit.error ? (
        <Banner tone="danger">{problemMessage(audit.error)}</Banner>
      ) : audit.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="history" title="No events yet" />
        </div>
      ) : (
        <DataTable aria-label="Platform audit" columns={columns} rows={audit.data.items} getRowId={(e) => e.id} getRowText={(e) => e.action} />
      )}
    </div>
  );
}
