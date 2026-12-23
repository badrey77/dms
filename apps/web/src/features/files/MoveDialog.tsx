import { getListFolderChildrenQueryOptions, useGetRootFolder } from '@dms/api-client';
import { AlertDialog, Button, Dialog, Spinner, Tree, TreeItem } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Key, Selection } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import type { OpItem } from './operations';

const PAGE = 200;

interface PickerNodeProps {
  id: string;
  name: string;
  isDisabled: boolean;
  expanded: Set<Key>;
  /** Folders that cannot be targets (the moving folders: their subtree is not even listed) and the source folder. */
  excluded: Set<string>;
  fromFolderId: string;
  /** Folder names by id, for the "Move to <name>" label. */
  names: Map<string, string>;
  /** The right a folder needs to be chosen (default `create`: a move target; `readMeta` for retention and legal holds). */
  requireRight?: string;
}

/** One folder of the picker; loads its subfolders when expanded. Folders refusing new items are disabled. */
export function PickerNode({ id, name, isDisabled, expanded, excluded, fromFolderId, names, requireRight = 'create' }: PickerNodeProps) {
  const { t } = useTranslation();
  const isExpanded = expanded.has(id);
  const children = useQuery({ ...getListFolderChildrenQueryOptions(id, { limit: PAGE }), enabled: isExpanded });
  const subfolders = (children.data?.items ?? []).filter((i) => i.kind === 'folder' && !excluded.has(i.id));
  names.set(id, name);
  return (
    <TreeItem
      id={id}
      title={name}
      textValue={name}
      isDisabled={isDisabled}
      hasChildItems={children.data ? subfolders.length > 0 : true}
      isLoading={isExpanded && children.isPending}
      loadingLabel={t('browse.loadingSubfolders')}
      toggleLabel={t('browse.expandCollapse')}
    >
      {subfolders.map((f) => (
        <PickerNode
          key={f.id}
          id={f.id}
          name={f.name}
          isDisabled={f.id === fromFolderId || !f.rights.includes(requireRight as never)}
          expanded={expanded}
          excluded={excluded}
          fromFolderId={fromFolderId}
          names={names}
          requireRight={requireRight}
        />
      ))}
    </TreeItem>
  );
}

export interface MoveDialogProps {
  items: OpItem[];
  /** The folder the items are in (not a useful target). */
  fromFolderId: string;
  /** Ancestor path of the source folder (root first), expanded initially. */
  pathIds?: string[];
  onClose: () => void;
  onMove: (target: { id: string; name: string }) => void;
}

/**
 * "Move to…" (S3, T2.41): the keyboard and screen-reader alternative to drag-and-drop (SC 2.5.7). An ARIA tree
 * with single selection: arrows move, Right/Left expand and collapse, Enter or Space selects; folders where the
 * user cannot add items, the current folder and the moving folders themselves cannot be chosen.
 */
export function MoveDialog({ items, fromFolderId, pathIds = [], onClose, onMove }: MoveDialogProps) {
  const { t } = useTranslation();
  const root = useGetRootFolder({ query: { staleTime: 5 * 60_000 } });
  const [expandedState, setExpanded] = useState<Set<Key> | null>(null);
  // Until the user toggles something, the root and the source folder's ancestors are open.
  const expanded = expandedState ?? new Set<Key>([...(root.data ? [root.data.id] : []), ...pathIds]);
  const [selected, setSelected] = useState<string | null>(null);
  const [names] = useState(() => new Map<string, string>());
  const excluded = new Set(items.filter((i) => i.kind === 'folder').map((i) => i.id));
  const title = items.length === 1 ? t('ops.move.dialogTitle', { name: items[0]!.name }) : t('ops.move.dialogTitleMany', { count: items.length });
  const targetName = selected ? names.get(selected) : undefined;

  return (
    <Dialog title={title} isOpen size="md" onOpenChange={(open) => !open && onClose()}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (selected && targetName) onMove({ id: selected, name: targetName });
        }}
      >
        <p className="m-0 text-fg" id="move-help">
          {t('ops.move.help')}
        </p>
        <div className="border border-subtle rounded-card p-1 max-h-80 overflow-auto">
          {root.data ? (
            <Tree
              aria-label={t('ops.move.treeLabel')}
              aria-describedby="move-help"
              selectionMode="single"
              // Folders you cannot pick stay focusable and expandable, so their subfolders remain reachable.
              disabledBehavior="selection"
              selectedKeys={selected ? new Set([selected]) : new Set()}
              onSelectionChange={(keys: Selection) => {
                const k = keys === 'all' ? null : ([...keys][0] ?? null);
                setSelected(k === null ? null : String(k));
              }}
              expandedKeys={expanded}
              onExpandedChange={(keys) => setExpanded(new Set(keys))}
            >
              <PickerNode
                id={root.data.id}
                name={root.data.name}
                isDisabled={root.data.id === fromFolderId || !root.data.rights.includes('create')}
                expanded={expanded}
                excluded={excluded}
                fromFolderId={fromFolderId}
                names={names}
              />
            </Tree>
          ) : (
            <Spinner label={t('browse.loadingFolder')} />
          )}
        </div>
        <p className="m-0 text-ink min-h-5" aria-live="polite" data-testid="move-target">
          {targetName ? t('ops.move.selected', { name: targetName }) : t('ops.move.nothingSelected')}
        </p>
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isDisabled={!selected}>
            {t('ops.move.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** "Delete" confirmation: documents go to the trash (restorable); folders must be empty. */
export function TrashDialog({ items, onClose, onConfirm }: { items: OpItem[]; onClose: () => void; onConfirm: () => void }) {
  const { t } = useTranslation();
  const one = items.length === 1 ? items[0]! : null;
  const folders = items.filter((i) => i.kind === 'folder').length;
  return (
    <AlertDialog
      isOpen
      destructive
      title={one ? t('ops.trash.confirmTitle', { name: one.name }) : t('ops.trash.confirmTitleMany', { count: items.length })}
      confirmLabel={t('ops.trash.confirm')}
      cancelLabel={t('items.cancel')}
      onOpenChange={(open) => !open && onClose()}
      onConfirm={onConfirm}
    >
      {t('ops.trash.confirmBody')}
      {folders > 0 && ` ${t('ops.trash.foldersMustBeEmpty')}`}
    </AlertDialog>
  );
}
