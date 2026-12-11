import type { ReactNode } from 'react';
import {
  Button as RACButton,
  Tree as RACTree,
  TreeItem as RACTreeItem,
  TreeItemContent,
  type TreeItemProps as RACTreeItemProps,
  type TreeProps as RACTreeProps,
} from 'react-aria-components';
import { cx, withClass } from '../utils';
import { Icon, type IconName } from './Icon';
import { Spinner } from './Feedback';

export type TreeProps<T> = RACTreeProps<T>;

/**
 * ARIA tree (React Aria): arrow-key navigation, typeahead, expand/collapse with Left/Right,
 * Enter/click triggers the item's action or `href`.
 */
export function Tree<T extends object>({ className, ...props }: TreeProps<T>) {
  return <RACTree {...props} className={withClass(className, 'flex flex-col gap-px outline-none text-sm')} />;
}

export interface TreeItemProps extends Omit<RACTreeItemProps, 'children' | 'textValue'> {
  /** Typeahead text; defaults to `title`. */
  textValue?: string;
  /** Visible label. */
  title: string;
  icon?: IconName;
  /** Icon to use while expanded (e.g. folder-open). */
  expandedIcon?: IconName;
  /** Whether the item is the current location (adds `aria-current` styling). */
  isCurrent?: boolean;
  /** Shows a spinner next to the label (children loading). */
  isLoading?: boolean;
  loadingLabel?: string;
  /** Accessible label of the expand/collapse button. */
  toggleLabel?: string;
  /** Nested TreeItems. */
  children?: ReactNode;
}

export function TreeItem({
  title,
  icon = 'folder',
  expandedIcon = 'folder-open',
  isCurrent,
  isLoading,
  loadingLabel = 'Loading',
  toggleLabel = 'Expand or collapse',
  children,
  className,
  ...props
}: TreeItemProps) {
  return (
    <RACTreeItem
      {...props}
      textValue={props.textValue ?? title}
      aria-current={isCurrent ? 'page' : undefined}
      className={withClass(className, ({ isFocusVisible, isSelected, isDropTarget }) =>
        cx(
          'group rounded-control cursor-pointer outline-none text-ink',
          isCurrent || isSelected ? 'bg-selected font-semibold' : 'hover:bg-hover',
          isFocusVisible && 'outline-2 outline-ink outline-offset-[-2px]',
          // Drop target: the handoff's dashed zone border (a signature element), not colour alone.
          isDropTarget && 'outline-2 outline-dashed outline-primary outline-offset-[-2px] bg-primary-tint',
        ),
      )}
    >
      <TreeItemContent>
        {({ hasChildItems, isExpanded, level }) => (
          <div
            className={cx('flex items-center gap-1 min-h-8 pr-2 border-l-[3px]', isCurrent ? 'border-ink' : 'border-transparent')}
            style={{ paddingInlineStart: `${level - 1 + 0.25}rem` }}
          >
            {hasChildItems ? (
              <RACButton
                slot="chevron"
                aria-label={toggleLabel}
                className="inline-flex items-center justify-center w-6 h-6 rounded-control text-muted hover:bg-hover cursor-pointer"
              >
                <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
              </RACButton>
            ) : (
              <span className="inline-block w-6" aria-hidden="true" />
            )}
            <Icon name={isExpanded ? expandedIcon : icon} size={16} className="shrink-0 text-muted" />
            <span className="truncate">{title}</span>
            {isLoading && <Spinner label={loadingLabel} size={14} className="ml-1" />}
          </div>
        )}
      </TreeItemContent>
      {children}
    </RACTreeItem>
  );
}
