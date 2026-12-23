import { useGetRootFolder } from '@dms/api-client';
import { Spinner, Tree } from '@dms/ui';
import { useState } from 'react';
import type { Key, Selection } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { PickerNode } from './MoveDialog';

export interface FolderPickerProps {
  label: string;
  selected: string | null;
  onSelect: (folder: { id: string; name: string }) => void;
  /** Ancestors of the current folder (root first), open initially. */
  pathIds?: string[];
  /** The right a folder needs to be selectable (default `create`). */
  requireRight?: string;
}

/** Keyboard-operable folder tree (single selection); folders where the user cannot add items are disabled. */
export function FolderPicker({ label, selected, onSelect, pathIds = [], requireRight = 'create' }: FolderPickerProps) {
  const { t } = useTranslation();
  const root = useGetRootFolder({ query: { staleTime: 5 * 60_000 } });
  const [expandedState, setExpanded] = useState<Set<Key> | null>(null);
  const expanded = expandedState ?? new Set<Key>([...(root.data ? [root.data.id] : []), ...pathIds]);
  const [names] = useState(() => new Map<string, string>());
  if (!root.data) return <Spinner label={t('browse.loadingFolder')} />;
  return (
    <Tree
      aria-label={label}
      selectionMode="single"
      disabledBehavior="selection"
      selectedKeys={selected ? new Set([selected]) : new Set()}
      onSelectionChange={(keys: Selection) => {
        const k = keys === 'all' ? null : ([...keys][0] ?? null);
        if (k !== null) onSelect({ id: String(k), name: names.get(String(k)) ?? '' });
      }}
      expandedKeys={expanded}
      onExpandedChange={(keys) => setExpanded(new Set(keys))}
    >
      <PickerNode
        id={root.data.id}
        name={root.data.name}
        isDisabled={!root.data.rights.includes(requireRight as never)}
        expanded={expanded}
        excluded={new Set()}
        fromFolderId=""
        names={names}
        requireRight={requireRight}
      />
    </Tree>
  );
}
