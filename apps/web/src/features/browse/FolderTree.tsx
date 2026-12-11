import { getListFolderChildrenQueryOptions } from '@dms/api-client';
import { Tree, TreeItem, useDragAndDrop, type DropItem } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { Key } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import type { OpItem } from '../files/operations';
import { browseHref } from './paths';

const TREE_PAGE = 200;

/** Drag type of grid rows (JSON `OpItem[]`), dropped onto tree folders to move them. */
export const DMS_ITEMS_TYPE = 'application/x-dms-items';

interface NodeProps {
  id: string;
  name: string;
  rootId: string;
  currentId: string | undefined;
  expanded: Set<Key>;
  names: Map<string, string>;
}

/** A folder row; loads its subfolders lazily the first time it is expanded. */
function FolderNode({ id, name, rootId, currentId, expanded, names }: NodeProps) {
  const { t } = useTranslation();
  const isExpanded = expanded.has(id);
  const children = useQuery({ ...getListFolderChildrenQueryOptions(id, { limit: TREE_PAGE }), enabled: isExpanded });
  const subfolders = children.data?.items.filter((item) => item.kind === 'folder') ?? [];
  // Unknown until loaded: offer the expander; once loaded, only folders with subfolders keep it.
  const hasChildItems = children.data ? subfolders.length > 0 : true;
  names.set(id, name);

  return (
    <TreeItem
      id={id}
      title={name}
      href={browseHref(id, rootId)}
      hasChildItems={hasChildItems}
      isCurrent={id === currentId}
      isLoading={isExpanded && children.isPending}
      loadingLabel={t('browse.loadingSubfolders')}
      toggleLabel={t('browse.expandCollapse')}
    >
      {subfolders.map((f) => (
        <FolderNode key={f.id} id={f.id} name={f.name} rootId={rootId} currentId={currentId} expanded={expanded} names={names} />
      ))}
    </TreeItem>
  );
}

export interface FolderTreeProps {
  rootId: string;
  rootName: string;
  currentId: string | undefined;
  /** Ancestor ids of the current folder (root first): expanded so the current folder is visible. */
  pathIds: string[];
  /** Grid rows dropped on a folder (drag-and-drop move, T2.41). The keyboard alternative is "Move to…". */
  onDropItems?: (target: { id: string; name: string }, items: OpItem[]) => void;
}

async function readItems(items: DropItem[]): Promise<OpItem[]> {
  const out: OpItem[] = [];
  for (const item of items) {
    if (item.kind === 'text' && item.types.has(DMS_ITEMS_TYPE)) out.push(...(JSON.parse(await item.getText(DMS_ITEMS_TYPE)) as OpItem[]));
  }
  return out;
}

/** Folder tree (T0.46): RAC Tree with lazy children, current folder synced with the URL; a drop target for rows. */
export function FolderTree({ rootId, rootName, currentId, pathIds, onDropItems }: FolderTreeProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<Key>>(() => new Set<Key>([rootId, ...pathIds]));
  const names = useRef(new Map<string, string>()).current;

  // Navigating elsewhere (breadcrumbs, list, back/forward) reveals the new location without collapsing others.
  const pathKey = pathIds.join('/');
  useEffect(() => {
    setExpanded((prev) => {
      const missing = [rootId, ...pathIds].filter((id) => !prev.has(id));
      return missing.length ? new Set([...prev, ...missing]) : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pathKey captures pathIds
  }, [rootId, pathKey]);

  const { dragAndDropHooks } = useDragAndDrop({
    acceptedDragTypes: [DMS_ITEMS_TYPE],
    // Only "onto a folder" (no reordering); the current folder is not a useful target.
    getDropOperation: (target) => (target.type === 'item' && target.dropPosition === 'on' && target.key !== currentId ? 'move' : 'cancel'),
    onItemDrop: async (e) => {
      if (!onDropItems || e.target.dropPosition !== 'on') return;
      const id = String(e.target.key);
      onDropItems({ id, name: names.get(id) ?? '' }, await readItems(e.items));
    },
  });

  return (
    <Tree
      aria-label={t('browse.folderTree')}
      expandedKeys={expanded}
      onExpandedChange={setExpanded}
      dragAndDropHooks={onDropItems ? dragAndDropHooks : undefined}
    >
      <FolderNode id={rootId} name={rootName} rootId={rootId} currentId={currentId} expanded={expanded} names={names} />
    </Tree>
  );
}
