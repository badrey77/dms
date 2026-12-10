import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { DataTable, type DataTableColumn, type Selection } from './DataTable';
import { StatusPill } from './Feedback';
import { Icon } from './Icon';

interface Row {
  id: string;
  name: string;
  kind: 'folder' | 'document';
  status: 'active' | 'processing' | 'failed' | 'locked';
  modified: string;
  by: string;
}

const statusPill = (r: Row) =>
  r.status === 'processing' ? (
    <StatusPill tone="pipeline">Processing</StatusPill>
  ) : r.status === 'failed' ? (
    <StatusPill tone="danger" icon="alert">
      Failed
    </StatusPill>
  ) : r.status === 'locked' ? (
    <StatusPill icon="lock">Checked out by J. Doe</StatusPill>
  ) : null;

const columns: DataTableColumn<Row>[] = [
  {
    id: 'name',
    header: 'Name',
    isRowHeader: true,
    sortValue: (r) => r.name,
    cell: (r) => (
      <span className="inline-flex items-center gap-2">
        <Icon name={r.kind === 'folder' ? 'folder' : 'document'} className="text-muted" />
        {r.name}
      </span>
    ),
  },
  { id: 'status', header: 'Status', cell: statusPill },
  { id: 'modified', header: 'Modified', sortValue: (r) => r.modified, cell: (r) => r.modified },
  { id: 'by', header: 'By', sortValue: (r) => r.by, cell: (r) => r.by },
];

const sample: Row[] = [
  { id: 'q1', name: 'Q1', kind: 'folder', status: 'active', modified: '2026-03-31', by: 'Alice Martin' },
  { id: 'q2', name: 'Q2', kind: 'folder', status: 'active', modified: '2026-06-30', by: 'Alice Martin' },
  { id: 'd1', name: 'INV-4471.pdf', kind: 'document', status: 'locked', modified: '2026-11-02', by: 'J. Doe' },
  { id: 'd2', name: 'INV-4472.pdf', kind: 'document', status: 'processing', modified: '2026-11-03', by: 'Alice Martin' },
  { id: 'd3', name: 'scan_0012.tif', kind: 'document', status: 'failed', modified: '2026-11-04', by: 'Bob Brown' },
];

const group = (r: Row) => (r.kind === 'folder' ? 0 : 1);

const meta = {
  title: 'DataTable',
  component: DataTable<Row>,
  args: {
    'aria-label': 'Contents of Invoices 2026',
    columns,
    rows: sample,
    getRowId: (r: Row) => r.id,
    sortGroup: group,
    defaultSortDescriptor: { column: 'name', direction: 'ascending' },
  },
} satisfies Meta<typeof DataTable<Row>>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Single selection, sortable headers, folders first; Enter or double-click opens. */
export const Default: Story = { args: { selectionMode: 'single' } };

function MultiSelectDemo() {
  const [selected, setSelected] = useState<Selection>(new Set(['d1']));
  const [opened, setOpened] = useState<string | null>(null);
  const count = selected === 'all' ? sample.length : selected.size;
  return (
    <div className="flex flex-col gap-2">
      <DataTable
        aria-label="Contents of Invoices 2026"
        columns={columns}
        rows={sample}
        getRowId={(r) => r.id}
        sortGroup={group}
        selectionMode="multiple"
        showCheckboxes
        selectedKeys={selected}
        onSelectionChange={setSelected}
        onRowAction={setOpened}
        columnChooserLabel="Choose columns"
      />
      <p className="m-0 text-muted" aria-live="polite">
        {count} selected{opened ? ` · opened ${opened}` : ''}
      </p>
    </div>
  );
}

/** Checkboxes, Shift/Ctrl extension, select all, column chooser. */
export const MultiSelect: Story = { render: () => <MultiSelectDemo /> };

const many: Row[] = Array.from({ length: 10_000 }, (_, i) => ({
  id: `d${i}`,
  name: `Document ${String(i).padStart(5, '0')}.pdf`,
  kind: 'document',
  status: i % 97 === 0 ? 'processing' : 'active',
  modified: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
  by: i % 2 ? 'Alice Martin' : 'Bob Brown',
}));

/** 10k rows, virtualized (only visible rows are in the DOM). */
export const TenThousandRows: Story = {
  args: { rows: many, selectionMode: 'multiple', height: '28rem', 'aria-label': 'Large folder' },
};

export const Empty: Story = {
  args: { rows: [], renderEmptyState: () => <p className="text-muted text-center py-8 m-0">This folder is empty</p> },
};
