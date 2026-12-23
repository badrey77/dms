import type { ReactNode } from 'react';
import { cx } from '../utils';
import { Checkbox } from './Forms';
import { Icon } from './Icon';

export interface RightsMatrixRow {
  /** Right id, e.g. `readContent`. */
  id: string;
  label: string;
  /** Short explanation, linked to every checkbox of the row (aria-describedby). */
  description?: string;
  /** Rows with the same group are listed together under the group's header. */
  group?: string;
}

export interface RightsMatrixColumn {
  /** Principal key, e.g. `user:<id>`. */
  id: string;
  /** Principal name: used in checkbox labels ("Download for Bob Brown"). */
  label: string;
  /** Custom header content (preset select, remove button…); defaults to `label`. */
  header?: ReactNode;
  /** A read-only column (e.g. an inherited entry). */
  isReadOnly?: boolean;
}

export interface RightsMatrixProps {
  /** Table caption (visible). */
  caption: string;
  /** Hides the caption visually. */
  hideCaption?: boolean;
  /** Header of the first column ("Right"). */
  rightHeader: string;
  rows: RightsMatrixRow[];
  columns: RightsMatrixColumn[];
  /** Granted rights per column id. */
  value: Record<string, readonly string[]>;
  onChange?: (columnId: string, rights: string[]) => void;
  /** Everything read-only. */
  isReadOnly?: boolean;
  /** Screen-reader text of a granted / not granted cell in read-only mode. */
  grantedLabel?: string;
  notGrantedLabel?: string;
  /** Accessible name of an editable cell; default "<right> for <principal>". */
  cellLabel?: (row: RightsMatrixRow, column: RightsMatrixColumn) => string;
  className?: string;
}

/**
 * Rights × principals table (UI plan S4): one row per right (13 in v1, D-02), one column per ACL entry. Editable
 * cells are checkboxes named "<right> for <principal>"; read-only cells show a check mark with text for screen
 * readers, so the state never depends on colour or the icon alone. Real table semantics (row and column
 * headers), so screen readers announce both headers when moving between cells.
 */
export function RightsMatrix({
  caption,
  hideCaption,
  rightHeader,
  rows,
  columns,
  value,
  onChange,
  isReadOnly,
  grantedLabel = 'Granted',
  notGrantedLabel = 'Not granted',
  cellLabel = (row, col) => `${row.label} for ${col.label}`,
  className,
}: RightsMatrixProps) {
  const groups: Array<{ name: string | undefined; rows: RightsMatrixRow[] }> = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && last.name === row.group) last.rows.push(row);
    else groups.push({ name: row.group, rows: [row] });
  }
  const toggle = (col: RightsMatrixColumn, rightId: string, on: boolean) => {
    const current = new Set(value[col.id] ?? []);
    if (on) current.add(rightId);
    else current.delete(rightId);
    onChange?.(col.id, rows.map((r) => r.id).filter((id) => current.has(id)));
  };

  return (
    <div className={cx('overflow-auto border border-subtle rounded-card bg-surface', className)}>
      <table className="w-full border-separate border-spacing-0 text-sm">
        <caption className={cx('text-start font-semibold text-ink px-3 py-2', hideCaption && 'sr-only')}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className="label-mono text-muted text-start font-medium px-3 py-2 border-b border-subtle sticky start-0 bg-surface">
              {rightHeader}
            </th>
            {columns.map((col) => (
              <th key={col.id} scope="col" className="text-start font-semibold text-ink px-3 py-2 border-b border-subtle align-bottom min-w-36">
                {col.header ?? col.label}
              </th>
            ))}
          </tr>
        </thead>
        {groups.map((group, gi) => (
          <tbody key={group.name ?? gi}>
            {group.name && (
              <tr>
                <th scope="rowgroup" colSpan={columns.length + 1} className="label-mono text-muted text-start font-medium px-3 pt-3 pb-1 bg-canvas">
                  {group.name}
                </th>
              </tr>
            )}
            {group.rows.map((row) => {
              const descId = row.description ? `rm-desc-${row.id}` : undefined;
              return (
                <tr key={row.id} className="hover:bg-hover">
                  <th scope="row" className="text-start font-normal text-ink px-3 py-1.5 border-b border-subtle sticky start-0 bg-surface">
                    <span className="block">{row.label}</span>
                    {row.description && (
                      <span id={descId} className="block text-xs text-muted">
                        {row.description}
                      </span>
                    )}
                  </th>
                  {columns.map((col) => {
                    const granted = (value[col.id] ?? []).includes(row.id);
                    const readOnly = isReadOnly || col.isReadOnly || !onChange;
                    return (
                      <td key={col.id} className="px-3 py-1.5 border-b border-subtle">
                        {readOnly ? (
                          <span className="inline-flex items-center gap-1 text-ink">
                            {granted ? <Icon name="check" size={16} /> : <span aria-hidden="true" className="text-muted">–</span>}
                            <span className="sr-only">{granted ? grantedLabel : notGrantedLabel}</span>
                          </span>
                        ) : (
                          <Checkbox
                            isSelected={granted}
                            onChange={(on) => toggle(col, row.id, on)}
                            aria-label={cellLabel(row, col)}
                            aria-describedby={descId}
                          />
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}
