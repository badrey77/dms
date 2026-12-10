import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, sortRows, type DataTableColumn } from './DataTable';

interface Item {
  id: string;
  name: string;
  kind: 'folder' | 'document';
  size: number;
}

const rows: Item[] = [
  { id: 'd2', name: 'invoice-10.pdf', kind: 'document', size: 30 },
  { id: 'f1', name: 'Zeta', kind: 'folder', size: 0 },
  { id: 'd1', name: 'invoice-9.pdf', kind: 'document', size: 10 },
  { id: 'f2', name: 'Alpha', kind: 'folder', size: 0 },
];

const columns: DataTableColumn<Item>[] = [
  { id: 'name', header: 'Name', isRowHeader: true, cell: (r) => r.name, sortValue: (r) => r.name },
  { id: 'kind', header: 'Type', cell: (r) => r.kind, sortValue: (r) => r.kind },
  { id: 'size', header: 'Size', cell: (r) => `${r.size} KB`, sortValue: (r) => r.size, align: 'end' },
];

const group = (r: Item) => (r.kind === 'folder' ? 0 : 1);

function names() {
  return screen
    .getAllByRole('rowheader')
    .map((c) => c.textContent);
}

describe('sortRows', () => {
  it('sorts by group, then naturally by the column, stable for ties', () => {
    const out = sortRows(rows, columns, { column: 'name', direction: 'ascending' }, group);
    expect(out.map((r) => r.name)).toEqual(['Alpha', 'Zeta', 'invoice-9.pdf', 'invoice-10.pdf']);
    const desc = sortRows(rows, columns, { column: 'size', direction: 'descending' });
    expect(desc.map((r) => r.id)).toEqual(['d2', 'd1', 'f1', 'f2']);
  });
});

describe('DataTable', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders an ARIA grid with a row header column and sortable headers', async () => {
    const user = userEvent.setup();
    render(
      <DataTable
        aria-label="Contents"
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        sortGroup={group}
        defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
      />,
    );
    const grid = screen.getByRole('grid', { name: 'Contents' });
    expect(within(grid).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Name', 'Type', 'Size']);
    expect(names()).toEqual(['Alpha', 'Zeta', 'invoice-9.pdf', 'invoice-10.pdf']);
    const nameHeader = screen.getByRole('columnheader', { name: 'Name' });
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');

    await user.click(nameHeader);
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    expect(names()).toEqual(['Zeta', 'Alpha', 'invoice-10.pdf', 'invoice-9.pdf']);
  });

  it('selects with click, extends with Shift+Arrow, opens with Enter and double-click, and reports F2', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    const onRowAction = vi.fn();
    const onRowKeyDown = vi.fn();
    render(
      <DataTable
        aria-label="Contents"
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        selectionMode="multiple"
        onSelectionChange={onSelectionChange}
        onRowAction={onRowAction}
        onRowKeyDown={(e, id) => e.key === 'F2' && onRowKeyDown(id)}
      />,
    );
    const first = screen.getAllByRole('row')[1]!;
    await user.click(within(first).getByRole('rowheader'));
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect([...(onSelectionChange.mock.lastCall?.[0] as Set<string>)]).toEqual(['d2']);

    await user.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect([...(onSelectionChange.mock.lastCall?.[0] as Set<string>)].sort()).toEqual(['d2', 'f1']);

    await user.keyboard('{Enter}');
    expect(onRowAction).toHaveBeenLastCalledWith('f1');

    await user.dblClick(within(screen.getAllByRole('row')[3]!).getByRole('rowheader'));
    expect(onRowAction).toHaveBeenLastCalledWith('d1');

    await user.keyboard('{F2}');
    expect(onRowKeyDown).toHaveBeenLastCalledWith('d1');
  });

  it('shows selection checkboxes and a select-all checkbox in multiple mode', async () => {
    const user = userEvent.setup();
    render(
      <DataTable aria-label="Contents" columns={columns} rows={rows} getRowId={(r) => r.id} selectionMode="multiple" showCheckboxes />,
    );
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(rows.length + 1);
    await user.click(boxes[0]!);
    for (const row of screen.getAllByRole('row').slice(1)) expect(row).toHaveAttribute('aria-selected', 'true');
  });

  it('column chooser hides and shows columns; the name column cannot be hidden', async () => {
    const user = userEvent.setup();
    const onVisible = vi.fn();
    render(
      <DataTable
        aria-label="Contents"
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        columnChooserLabel="Choose columns"
        onVisibleColumnsChange={onVisible}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Choose columns' }));
    const menu = screen.getByRole('menu', { name: 'Choose columns' });
    expect(within(menu).getAllByRole('menuitemcheckbox').map((i) => i.textContent)).toEqual(['Type', 'Size']);
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: 'Type' }));
    expect(onVisible).toHaveBeenLastCalledWith(['name', 'size']);
    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Name', 'Size']);
  });

  it('renders the empty state', () => {
    render(
      <DataTable aria-label="Contents" columns={columns} rows={[]} getRowId={(r) => r.id} renderEmptyState={() => 'Nothing here'} />,
    );
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });

  it('virtualizes large data sets: only visible rows are in the DOM, aria-rowcount has the total', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => 1000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => 400);
    const many: Item[] = Array.from({ length: 10_000 }, (_, i) => ({ id: `d${i}`, name: `Document ${i}`, kind: 'document', size: i }));
    render(<DataTable aria-label="Big" columns={columns} rows={many} getRowId={(r) => r.id} rowHeight={40} />);
    const grid = screen.getByRole('grid', { name: 'Big' });
    expect(grid).toHaveAttribute('aria-rowcount', String(many.length + 1));
    const rendered = within(grid).getAllByRole('row').length;
    expect(rendered).toBeGreaterThan(1);
    expect(rendered).toBeLessThan(60);
    act(() => {
      grid.scrollTop = 40 * 5000;
      fireEvent.scroll(grid);
    });
    expect(within(grid).getAllByRole('rowheader').some((c) => /Document 50\d\d/.test(c.textContent ?? ''))).toBe(true);
  });
});
