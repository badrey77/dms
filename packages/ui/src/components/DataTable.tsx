import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Cell,
  Column,
  type ColumnProps,
  type DragAndDropHooks,
  Row,
  type Selection,
  type SortDescriptor,
  Table,
  TableBody,
  TableHeader,
  TableLayout,
  Virtualizer,
} from 'react-aria-components';
import { cx } from '../utils';
import { ROW_HEIGHT, useDensity } from '../density';
import { IconButton } from './Button';
import { Checkbox } from './Forms';
import { Icon } from './Icon';
import { Menu, MenuItem } from './Overlays';

export type { Selection, SortDescriptor } from 'react-aria-components';

export interface DataTableColumn<T> {
  id: string;
  /** Visible header text (also the column chooser label). */
  header: string;
  /** Hides the header text visually (still read by screen readers), e.g. a status-icon column. */
  hideHeader?: boolean;
  cell: (row: T) => ReactNode;
  /** The row's name column: screen readers announce it when moving between rows. Exactly one column should set it. */
  isRowHeader?: boolean;
  /** Client-side sorting key. A column is sortable when it has one (or when `manualSorting` and `allowsSorting`). */
  sortValue?: (row: T) => string | number | null | undefined;
  allowsSorting?: boolean;
  /** Whether the column chooser may hide it. Defaults to true except for the row header. */
  hideable?: boolean;
  width?: ColumnProps['width'];
  minWidth?: ColumnProps['minWidth'];
  align?: 'start' | 'end';
}

export interface DataTableProps<T> {
  'aria-label'?: string;
  'aria-labelledby'?: string;
  columns: DataTableColumn<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  /** Typeahead text of a row (defaults to the row header cell when it is a string). */
  getRowText?: (row: T) => string;
  /** Extra classes per row (e.g. a dimmed failed row). */
  getRowClassName?: (row: T) => string | undefined;

  selectionMode?: 'none' | 'single' | 'multiple';
  /** Shows a checkbox column when `selectionMode` is `multiple`. */
  showCheckboxes?: boolean;
  selectedKeys?: Selection;
  defaultSelectedKeys?: Selection;
  onSelectionChange?: (keys: Selection) => void;
  /** Enter or double-click on a row (e.g. open). */
  onRowAction?: (id: string) => void;
  /** Key presses on a focused row, e.g. F2 to rename. */
  onRowKeyDown?: (event: KeyboardEvent, id: string) => void;

  sortDescriptor?: SortDescriptor;
  defaultSortDescriptor?: SortDescriptor;
  onSortChange?: (sort: SortDescriptor) => void;
  /** The caller sorts `rows` (server-side sorting); otherwise rows are sorted with the columns' `sortValue`. */
  manualSorting?: boolean;
  /** Sorts groups before the column sort, e.g. folders (0) before documents (1). */
  sortGroup?: (row: T) => number;

  /** Column chooser: ids of visible columns (controlled) and change callback (persist to preferences). */
  visibleColumns?: string[];
  defaultVisibleColumns?: string[];
  onVisibleColumnsChange?: (ids: string[]) => void;
  /** Accessible label of the column chooser button; the chooser is shown when set. */
  columnChooserLabel?: string;

  /** `auto` (default) virtualizes above `virtualizeThreshold` rows. */
  virtualized?: boolean | 'auto';
  virtualizeThreshold?: number;
  /** Height of the scroll viewport (CSS length); required for virtualization. Default 32rem. */
  height?: string;
  /** Row height in px for virtualization. Default: the current density's row height (40 or 32). */
  rowHeight?: number;
  renderEmptyState?: () => ReactNode;
  className?: string;
  /** React Aria drag and drop (`useDragAndDrop`), e.g. dragging rows onto folder tree items. */
  dragAndDropHooks?: DragAndDropHooks;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compare(a: string | number | null | undefined, b: string | number | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return collator.compare(String(a), String(b));
}

/** Sorts rows by group, then by the sort column's `sortValue` (stable). Exported for tests and server fallbacks. */
export function sortRows<T>(rows: T[], columns: DataTableColumn<T>[], sort: SortDescriptor | undefined, group?: (row: T) => number): T[] {
  const col = sort ? columns.find((c) => c.id === sort.column) : undefined;
  if (!col?.sortValue && !group) return rows;
  const dir = sort?.direction === 'descending' ? -1 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((x, y) => {
      const g = group ? group(x.row) - group(y.row) : 0;
      if (g !== 0) return g;
      const c = col?.sortValue ? compare(col.sortValue(x.row), col.sortValue(y.row)) * dir : 0;
      return c !== 0 ? c : x.index - y.index;
    })
    .map((e) => e.row);
}

const headerCell =
  'label-mono text-muted text-left font-medium px-3 h-9 border-b border-subtle bg-surface outline-none whitespace-nowrap ' +
  'data-[focus-visible]:outline-2 data-[focus-visible]:outline-ink data-[focus-visible]:outline-offset-[-2px]';

/**
 * Data grid (UI plan §5 1.1) on the React Aria Table: ARIA grid keyboard pattern (arrows, Home/End, PgUp/PgDn,
 * typeahead), single or multiple selection (Space, Shift/Ctrl + arrows or click), Enter / double-click row action,
 * sortable headers (`aria-sort`), a column chooser, and virtualization for large folders.
 */
export function DataTable<T>(props: DataTableProps<T>) {
  const {
    columns,
    rows,
    getRowId,
    getRowText,
    getRowClassName,
    selectionMode = 'none',
    showCheckboxes = false,
    onRowAction,
    onRowKeyDown,
    manualSorting = false,
    sortGroup,
    columnChooserLabel,
    virtualized = 'auto',
    virtualizeThreshold = 100,
    height = '32rem',
    rowHeight: rowHeightProp,
    renderEmptyState,
    className,
    dragAndDropHooks,
  } = props;

  const density = useDensity();
  const rowHeight = rowHeightProp ?? ROW_HEIGHT[density];

  const [innerSort, setInnerSort] = useState<SortDescriptor | undefined>(props.defaultSortDescriptor);
  const sort = props.sortDescriptor ?? innerSort;
  const setSort = (s: SortDescriptor) => {
    if (props.sortDescriptor === undefined) setInnerSort(s);
    props.onSortChange?.(s);
  };

  const allIds = columns.map((c) => c.id);
  const [innerVisible, setInnerVisible] = useState<string[]>(props.defaultVisibleColumns ?? allIds);
  const visibleIds = props.visibleColumns ?? innerVisible;
  const setVisible = (ids: string[]) => {
    if (props.visibleColumns === undefined) setInnerVisible(ids);
    props.onVisibleColumnsChange?.(ids);
  };

  const shown = columns.filter((c) => c.hideable === false || c.isRowHeader || visibleIds.includes(c.id));
  const sorted = useMemo(
    () => (manualSorting ? rows : sortRows(rows, columns, sort, sortGroup)),
    [manualSorting, rows, columns, sort, sortGroup],
  );
  const withCheckboxes = selectionMode === 'multiple' && showCheckboxes;
  const isVirtualized = virtualized === 'auto' ? rows.length > virtualizeThreshold : virtualized;
  const rowHeader = columns.find((c) => c.isRowHeader);

  const table = (
    <Table
      aria-label={props['aria-label']}
      aria-labelledby={props['aria-labelledby']}
      selectionMode={selectionMode}
      selectionBehavior="replace"
      selectedKeys={props.selectedKeys}
      defaultSelectedKeys={props.defaultSelectedKeys}
      onSelectionChange={props.onSelectionChange}
      onRowAction={onRowAction ? (key) => onRowAction(String(key)) : undefined}
      sortDescriptor={sort}
      onSortChange={setSort}
      dragAndDropHooks={dragAndDropHooks}
      className={cx('w-full border-separate border-spacing-0 text-sm outline-none', isVirtualized && 'block overflow-auto')}
      style={isVirtualized ? { height } : undefined}
    >
      <TableHeader className="sticky top-0 z-10">
        {withCheckboxes && (
          <Column width={44} minWidth={44} className={headerCell}>
            <Checkbox slot="selection" />
          </Column>
        )}
        {shown.map((c) => (
          <Column
            key={c.id}
            id={c.id}
            isRowHeader={c.isRowHeader}
            allowsSorting={!!c.sortValue || (manualSorting && c.allowsSorting)}
            width={c.width}
            minWidth={c.minWidth}
            textValue={c.header}
            className={cx(headerCell, c.align === 'end' && 'text-right')}
          >
            {({ allowsSorting, sortDirection }) => (
              <span className={cx('inline-flex items-center gap-1', allowsSorting && 'cursor-pointer hover:text-ink')}>
                <span className={c.hideHeader ? 'sr-only' : undefined}>{c.header}</span>
                {allowsSorting && sortDirection && (
                  <Icon name={sortDirection === 'ascending' ? 'chevron-up' : 'chevron-down'} size={12} />
                )}
              </span>
            )}
          </Column>
        ))}
      </TableHeader>
      <TableBody
        items={sorted}
        dependencies={[shown, withCheckboxes]}
        renderEmptyState={renderEmptyState ? () => renderEmptyState() : undefined}
      >
        {(row) => {
          const id = getRowId(row);
          const text = getRowText?.(row) ?? String(rowHeader?.sortValue?.(row) ?? id);
          return (
            <Row
              id={id}
              textValue={text}
              data-row-id={id}
              columns={shown}
              dependencies={[shown, withCheckboxes]}
              className={({ isSelected, isFocusVisible, isDragging }) =>
                cx(
                  'group cursor-default outline-none text-ink',
                  isSelected ? 'bg-selected shadow-[inset_3px_0_0_var(--color-ink)]' : 'hover:bg-hover',
                  isFocusVisible && 'outline-2 outline-ink outline-offset-[-2px]',
                  isDragging && 'opacity-60',
                  getRowClassName?.(row),
                )
              }
              // Virtualized: the layout sizes a wrapper and positions the cells absolutely, so the row must fill the wrapper or it collapses
              // to 0 px (no selection or hover background, and the row counts as hidden).
              style={isVirtualized ? { height: '100%' } : { height: 'var(--row-h)' }}
            >
              {withCheckboxes && (
                <Cell className="px-3 border-b border-subtle">
                  <Checkbox slot="selection" />
                </Cell>
              )}
              {shown.map((c) => (
                <Cell
                  key={c.id}
                  className={cx(
                    'px-3 py-1 border-b border-subtle align-middle outline-none',
                    'data-[focus-visible]:outline-2 data-[focus-visible]:outline-ink data-[focus-visible]:outline-offset-[-2px]',
                    c.align === 'end' && 'text-right',
                  )}
                >
                  {c.cell(row)}
                </Cell>
              ))}
            </Row>
          );
        }}
      </TableBody>
    </Table>
  );

  const hideable = columns.filter((c) => c.hideable !== false && !c.isRowHeader);

  return (
    <div className={cx('flex flex-col gap-1', className)}>
      {columnChooserLabel && hideable.length > 0 && (
        <div className="flex justify-end">
          <Menu
            aria-label={columnChooserLabel}
            selectionMode="multiple"
            selectedKeys={new Set(visibleIds)}
            onSelectionChange={(keys) => {
              const set = keys === 'all' ? new Set(allIds) : new Set([...keys].map(String));
              setVisible(allIds.filter((id) => set.has(id)));
            }}
            trigger={
              <IconButton aria-label={columnChooserLabel}>
                <Icon name="columns" />
              </IconButton>
            }
          >
            {hideable.map((c) => (
              <MenuItem key={c.id} id={c.id} textValue={c.header}>
                {({ isSelected }) => (
                  <>
                    <span className="inline-flex w-4 justify-center">{isSelected && <Icon name="check" size={14} />}</span>
                    {c.header}
                  </>
                )}
              </MenuItem>
            ))}
          </Menu>
        </div>
      )}
      {/* The key handler only observes keys bubbling up from the focused grid row (the grid owns focus). */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div
        className={cx('bg-surface border border-subtle rounded-card', !isVirtualized && 'overflow-auto')}
        style={isVirtualized ? undefined : { maxHeight: height }}
        onKeyDown={
          onRowKeyDown
            ? (e) => {
                const rowEl = (e.target as HTMLElement).closest<HTMLElement>('[data-row-id]');
                const id = rowEl?.dataset.rowId;
                if (id) onRowKeyDown(e, id);
              }
            : undefined
        }
      >
        {isVirtualized ? (
          <Virtualizer layout={TableLayout} layoutOptions={{ rowHeight, headingHeight: 36 }}>
            {table}
          </Virtualizer>
        ) : (
          table
        )}
      </div>
    </div>
  );
}
