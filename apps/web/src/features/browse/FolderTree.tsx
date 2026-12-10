import { getListFolderChildrenQueryOptions } from '@dms/api-client';
import { Tree, TreeItem } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Key } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { browseHref } from './paths';

const TREE_PAGE = 200;

interface NodeProps {
  id: string;
  name: string;
  rootId: string;
  currentId: string | undefined;
  expanded: Set<Key>;
}

/** A folder row; loads its subfolders lazily the first time it is expanded. */
function FolderNode({ id, name, rootId, currentId, expanded }: NodeProps) {
  const { t } = useTranslation();
  const isExpanded = expanded.has(id);
  const children = useQuery({ ...getListFolderChildrenQueryOptions(id, { limit: TREE_PAGE }), enabled: isExpanded });
  const subfolders = children.data?.items.filter((item) => item.kind === 'folder') ?? [];
  // Unknown until loaded: offer the expander; once loaded, only folders with subfolders keep it.
  const hasChildItems = children.data ? subfolders.length > 0 : true;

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
        <FolderNode key={f.id} id={f.id} name={f.name} rootId={rootId} currentId={currentId} expanded={expanded} />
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
}

/** Folder tree (T0.46): RAC Tree with lazy children, current folder synced with the URL. */
export function FolderTree({ rootId, rootName, currentId, pathIds }: FolderTreeProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<Key>>(() => new Set<Key>([rootId, ...pathIds]));

  // Navigating elsewhere (breadcrumbs, list, back/forward) reveals the new location without collapsing others.
  const pathKey = pathIds.join('/');
  useEffect(() => {
    setExpanded((prev) => {
      const missing = [rootId, ...pathIds].filter((id) => !prev.has(id));
      return missing.length ? new Set([...prev, ...missing]) : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pathKey captures pathIds
  }, [rootId, pathKey]);

  return (
    <Tree aria-label={t('browse.folderTree')} expandedKeys={expanded} onExpandedChange={setExpanded}>
      <FolderNode id={rootId} name={rootName} rootId={rootId} currentId={currentId} expanded={expanded} />
    </Tree>
  );
}
