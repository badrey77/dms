import {
  getListFolderChildrenQueryKey,
  isApiError,
  type ApiError,
  listFolderChildren,
  thumbnailUrl,
  useGetFolder,
  useGetRootFolder,
  type FolderChildItem,
  type FolderChildrenPage,
  type Phase1Document,
} from '@dms/api-client';
import {
  Breadcrumbs,
  Button,
  DataTable,
  EmptyState,
  ErrorState,
  Icon,
  KeyValueList,
  LinkButton,
  Menu,
  MenuItem,
  Skeleton,
  Spinner,
  useDragAndDrop,
  type DataTableColumn,
  type Selection,
  type SortDescriptor,
} from '@dms/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { useSession } from '../auth/session';
import { POLL_MS, useDocument } from '../documents/queries';
import { DocumentStatusBadges, isProcessing } from '../documents/status';
import { useGuard } from '../records/guards';
import { ForbiddenPage } from '../errors/ErrorPages';
import { MoveDialog, TrashDialog } from '../files/MoveDialog';
import { useBulkOperations } from '../files/bulk';
import { useItemOperations, type OpItem } from '../files/operations';
import { PermissionsDialog } from '../permissions/PermissionsDialog';
import { UploadDialog } from '../upload/UploadDialog';
import { hasFiles, readDropped } from '../upload/dropped';
import type { PickedFile } from '../upload/uploader';
import { documentHref } from '../viewer/paths';
import { DMS_ITEMS_TYPE, FolderTree } from './FolderTree';
import { NewFolderDialog, RenameDialog } from './ItemDialogs';
import { FolderOcrDialog } from './FolderOcrDialog';
import { browseHref } from './paths';
import { intlLocale } from '../../app/i18n';

const PAGE_SIZE = 200;
const COLUMNS_KEY = 'dms.browse.columns';
const SORTABLE = new Set(['name', 'type', 'modified']);

function useChildren(folderId: string | undefined) {
  return useInfiniteQuery({
    queryKey: [...getListFolderChildrenQueryKey(folderId ?? '', { limit: PAGE_SIZE }), 'infinite'],
    queryFn: ({ pageParam, signal }) =>
      listFolderChildren(folderId ?? '', { limit: PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }, undefined, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last: FolderChildrenPage) => last.nextCursor,
    enabled: !!folderId,
    // Rows still in the pipeline turn active by themselves: poll until none is processing (T1.41).
    refetchInterval: (q) =>
      q.state.data?.pages.some((p) => p.items.some((i) => isProcessing(i as FolderChildItem))) ? POLL_MS : false,
  });
}

/** Small first-page thumbnail for active documents; falls back to the type icon. */
function Thumb({ item }: { item: FolderChildItem }) {
  const [failed, setFailed] = useState(false);
  if (item.kind === 'folder') return <Icon name="folder" size={18} className="text-muted shrink-0" />;
  const ready = item.status === undefined || item.status === 'active';
  if (!ready || failed) return <Icon name="document" size={18} className="text-muted shrink-0" />;
  return (
    <img
      key={item.updatedAt}
      src={thumbnailUrl(item.id)}
      alt=""
      loading="lazy"
      width={22}
      height={28}
      onError={() => setFailed(true)}
      className="w-[22px] h-7 object-cover border border-subtle rounded-sm bg-surface shrink-0"
      data-testid="row-thumbnail"
    />
  );
}

function canEditMeta(item: Pick<FolderChildItem, 'rights'>) {
  return !item.rights || item.rights.includes('editMeta');
}

const has = (item: Pick<FolderChildItem, 'rights'>, right: string) => !item.rights || item.rights.includes(right as never);
const toOp = (i: FolderChildItem): OpItem => ({ id: i.id, kind: i.kind, name: i.name, rowVersion: i.rowVersion ?? null });

type DialogState =
  | null
  | { kind: 'new-folder' }
  | { kind: 'upload'; files?: PickedFile[] }
  | { kind: 'ocr' }
  | { kind: 'rename'; item: FolderChildItem }
  | { kind: 'move'; items: OpItem[] }
  | { kind: 'trash'; items: OpItem[] }
  | { kind: 'permissions'; target: { kind: 'folder' | 'document'; id: string; name: string } };

function readVisibleColumns(): string[] | undefined {
  try {
    const v = localStorage.getItem(COLUMNS_KEY);
    return v ? (JSON.parse(v) as string[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Right-hand summary of the selected item (or the current folder). */
function DetailsPanel({
  item,
  folderName,
  folderPath,
  onOpen,
  onPermissions,
}: {
  item: FolderChildItem | null;
  folderName: string;
  folderPath: string;
  onOpen: (item: FolderChildItem) => void;
  onPermissions: (item: FolderChildItem) => void;
}) {
  const { t, i18n } = useTranslation();
  const { user } = useSession();
  const doc = useDocument(item?.kind === 'document' ? item.id : undefined);
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });

  if (!item) {
    return (
      <div className="flex flex-col gap-3">
        <p className="m-0 font-semibold text-ink break-words">{folderName}</p>
        <KeyValueList items={[{ key: 'path', label: t('browse.path'), value: <bdi dir="ltr">{folderPath}</bdi> }]} />
        <p className="m-0 text-muted">{t('browse.selectHint')}</p>
      </div>
    );
  }
  const d = doc.data?.data;
  const status = d ?? item;
  const failureReason = (d as Phase1Document | undefined)?.failureReason ?? item.failureReason;
  return (
    <div className="flex flex-col gap-3">
      {item.kind === 'document' && (item.status === undefined || item.status === 'active') && (
        <img
          key={item.updatedAt}
          src={thumbnailUrl(item.id)}
          alt={t('browse.thumbnailOf', { name: item.name })}
          className="w-full max-w-48 border border-subtle rounded-control bg-surface"
        />
      )}
      <p className="m-0 font-semibold text-ink break-words">{item.name}</p>
      {item.kind === 'document' && <DocumentStatusBadges item={status} meId={user.id} showStage />}
      <KeyValueList
        items={[
          { key: 'type', label: t('browse.columnType'), value: item.kind === 'folder' ? t('browse.typeFolder') : (d?.currentVersion?.mime ?? t('browse.typeDocument')) },
          ...(d?.currentVersion
            ? [
                { key: 'version', label: t('viewer.version'), value: `v${d.currentVersion.versionNo}` },
                ...(d.currentVersion.pageCount ? [{ key: 'pages', label: t('viewer.pages'), value: String(d.currentVersion.pageCount) }] : []),
              ]
            : []),
          ...(failureReason ? [{ key: 'failure', label: t('browse.failureReason'), value: failureReason }] : []),
          ...(d ? [{ key: 'createdBy', label: t('viewer.createdBy'), value: d.createdBy.displayName }] : []),
          { key: 'modified', label: t('browse.columnModified'), value: date.format(new Date(item.updatedAt)) },
        ]}
      />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onPress={() => onOpen(item)}>
          {t('browse.open')}
        </Button>
        <Button onPress={() => onPermissions(item)}>
          <Icon name="shield" />
          {t('permissions.open')}
        </Button>
      </div>
    </div>
  );
}

/** Folder browser v1 (T1.41): tree + grid + breadcrumbs + details; new folder, upload, rename (F2); URL state. */
function isNotFound(error: unknown): error is ApiError {
  return isApiError(error) && (error.status === 404 || error.status === 400);
}

export function BrowsePage() {
  const { t, i18n } = useTranslation();
  const { user } = useSession();
  const guard = useGuard();
  const navigate = useNavigate();
  const { folderId: paramId } = useParams();
  const [search, setSearch] = useSearchParams();
  const root = useGetRootFolder({ query: { staleTime: 5 * 60_000 } });
  const folderId = paramId ?? root.data?.id;
  const folder = useGetFolder(folderId ?? '', { query: { enabled: !!folderId } });
  const children = useChildren(folderId);

  // On /browse the root id comes from a cached query (staleTime 5 min). If that folder no longer exists (the tenant was
  // reseeded, or the tab outlived its data), fetch the root again once instead of showing "not found".
  const staleRoot = !paramId && !!root.data && (isNotFound(folder.error) || isNotFound(children.error));
  const rootRetriedFor = useRef<string | null>(null);
  useEffect(() => {
    if (staleRoot && root.data && rootRetriedFor.current !== root.data.id) {
      rootRetriedFor.current = root.data.id;
      void root.refetch();
    }
  }, [staleRoot, root]);
  const awaitingFreshRoot = staleRoot && (rootRetriedFor.current !== root.data?.id || root.isFetching);

  const [dialog, setDialog] = useState<DialogState>(null);
  const [fileDrag, setFileDrag] = useState(false);
  const ops = useItemOperations();
  const bulk = useBulkOperations();
  const [visibleColumns, setVisibleColumns] = useState<string[] | undefined>(readVisibleColumns);

  // URL state: ?sort=<column>&dir=asc|desc&sel=<id> (deep links restore the view; back/forward work).
  const sortParam = search.get('sort');
  const sort: SortDescriptor = {
    column: sortParam && SORTABLE.has(sortParam) ? sortParam : 'name',
    direction: search.get('dir') === 'desc' ? 'descending' : 'ascending',
  };
  const selectedId = search.get('sel');
  const [selection, setSelection] = useState<Selection>(() => new Set(selectedId ? [selectedId] : []));
  useEffect(() => setSelection(new Set(selectedId ? [selectedId] : [])), [folderId]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => (children.data?.pages.flatMap((p) => p.items) ?? []) as FolderChildItem[], [children.data]);
  const selectedIds = selection === 'all' ? items.map((i) => i.id) : [...selection].map(String);
  const single = selectedIds.length === 1 ? (items.find((i) => i.id === selectedIds[0]) ?? null) : null;
  const selectedItems = items.filter((i) => selectedIds.includes(i.id));

  // Drag rows onto tree folders (T2.41); the dragged set is the selection when the row is part of it.
  const { dragAndDropHooks } = useDragAndDrop({
    getItems: (keys) => {
      const dragged = items.filter((i) => keys.has(i.id)).map(toOp);
      return [{ [DMS_ITEMS_TYPE]: JSON.stringify(dragged), 'text/plain': dragged.map((d) => d.name).join(', ') }];
    },
    getAllowedDropOperations: () => ['move'],
  });

  const updateSearch = useCallback(
    (patch: Record<string, string | null>, replace = false) =>
      setSearch(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace },
      ),
    [setSearch],
  );

  const open = useCallback(
    (item: Pick<FolderChildItem, 'id' | 'kind'>) =>
      void navigate(item.kind === 'folder' ? browseHref(item.id, root.data?.id) : documentHref(item.id)),
    [navigate, root.data?.id],
  );

  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);
  const columns = useMemo<DataTableColumn<FolderChildItem>[]>(
    () => [
      {
        id: 'name',
        header: t('browse.columnName'),
        isRowHeader: true,
        sortValue: (r) => r.name,
        cell: (r) => (
          <span className="inline-flex items-center gap-2 min-w-0">
            <Thumb item={r} />
            <bdi className="truncate">{r.name}</bdi>
          </span>
        ),
      },
      {
        id: 'status',
        header: t('browse.columnStatus'),
        minWidth: 220,
        cell: (r) => (r.kind === 'document' ? <DocumentStatusBadges item={r} meId={user.id} wrap={false} /> : null),
      },
      {
        id: 'type',
        header: t('browse.columnType'),
        sortValue: (r) => (r.kind === 'folder' ? '' : (r.mime ?? 'document')),
        cell: (r) => <span className="text-fg">{r.kind === 'folder' ? t('browse.typeFolder') : t('browse.typeDocument')}</span>,
      },
      {
        id: 'modified',
        header: t('browse.columnModified'),
        sortValue: (r) => r.updatedAt,
        cell: (r) => (
          <time dateTime={r.updatedAt} className="text-fg whitespace-nowrap">
            {date.format(new Date(r.updatedAt))}
          </time>
        ),
      },
    ],
    [t, user.id, date],
  );

  // The children query can fail before the folder query does (both 404 for a missing folder): treat them alike.
  const error = awaitingFreshRoot ? null : (root.error ?? folder.error ?? children.error);
  if (isApiError(error) && error.status === 403) return <ForbiddenPage />;
  if (isNotFound(error)) {
    return (
      <div className="bg-surface border border-subtle rounded-card">
        <ErrorState
          headingLevel={1}
          icon="folder"
          title={t('browse.folderNotFoundTitle')}
          description={t('browse.folderNotFoundBody')}
          code={error.code}
          actions={<LinkButton href="/browse">{t('browse.backToRoot')}</LinkButton>}
        />
      </div>
    );
  }
  if (error) throw error; // route error boundary (offline / server error)

  if (!root.data || !folder.data || awaitingFreshRoot) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Spinner label={t('browse.loadingFolder')} />
        <Skeleton lines={4} className="max-w-xl" />
      </div>
    );
  }

  const rootId = root.data.id;
  const current = folder.data;
  const crumbs = [
    ...current.ancestors.map((a) => ({ id: a.id, label: a.name, href: browseHref(a.id, rootId) })),
    { id: current.id, label: current.name },
  ];
  // Lifecycle guards (Phase 14): rows held or frozen keep their buttons, disabled, with the translated reason as visible text.
  const moveReason = guard(selectedItems, 'editMetadata');
  const trashReason = guard(selectedItems, 'delete');
  const renameReason = single ? guard(single, 'editMetadata') : null;
  const renameTarget = single && canEditMeta(single) && !renameReason ? single : null;
  const canCreate = has(current, 'create');
  const canMove = selectedItems.length > 0 && selectedItems.every((i) => has(i, 'editMeta')) && !moveReason;
  const canTrash = selectedItems.length > 0 && selectedItems.every((i) => has(i, 'delete')) && !trashReason;
  const blockedReason = trashReason ?? moveReason ?? renameReason;
  const pathIds = [...current.ancestors.map((a) => a.id), current.id];
  const dropOnFolder = (target: { id: string; name: string }, dropped: OpItem[]) => {
    setSelection(new Set());
    updateSearch({ sel: null }, true);
    void ops.move(dropped, current.id, target);
  };

  const actions = (
    <>
      {canCreate && (
        <>
          <Button onPress={() => setDialog({ kind: 'new-folder' })}>
            <Icon name="plus" />
            {t('browse.newFolder')}
          </Button>
          <Button variant="primary" onPress={() => setDialog({ kind: 'upload' })}>
            <Icon name="upload" />
            {t('browse.upload')}
          </Button>
        </>
      )}
      {items.length > 0 && (
        <>
          <Button isDisabled={!renameTarget} onPress={() => renameTarget && setDialog({ kind: 'rename', item: renameTarget })}>
            <Icon name="pencil" />
            {t('browse.rename')}
            <span className="sr-only md:not-sr-only text-muted label-mono">F2</span>
          </Button>
          <Button isDisabled={!canMove} aria-describedby={moveReason ? 'bulk-reason' : undefined} onPress={() => setDialog({ kind: 'move', items: selectedItems.map(toOp) })}>
            <Icon name="move" />
            {t('ops.move.action')}
          </Button>
          <Button isDisabled={!canTrash} aria-describedby={trashReason ? 'bulk-reason' : undefined} onPress={() => setDialog({ kind: 'trash', items: selectedItems.map(toOp) })}>
            <Icon name="trash" />
            {t('ops.trash.action')}
          </Button>
          {blockedReason && (
            <span id="bulk-reason" className="text-sm text-fg" data-testid="bulk-reason">
              {blockedReason}
            </span>
          )}
        </>
      )}
      <Menu
        aria-label={t('browse.moreActions')}
        onAction={(key) => {
          if (key === 'folder-ocr') setDialog({ kind: 'ocr' });
          if (key === 'folder-permissions') setDialog({ kind: 'permissions', target: { kind: 'folder', id: current.id, name: current.name } });
          if (key === 'item-permissions' && single) setDialog({ kind: 'permissions', target: { kind: single.kind, id: single.id, name: single.name } });
        }}
        trigger={
          <Button aria-label={t('browse.moreActions')}>
            <Icon name="more" />
          </Button>
        }
      >
        {single && (
          <MenuItem id="item-permissions" textValue={t('permissions.openFor', { name: single.name })}>
            <Icon name="shield" />
            {t('permissions.openFor', { name: single.name })}
          </MenuItem>
        )}
        {has(current, 'editMeta') && (
          <MenuItem id="folder-ocr" textValue={t('ocr.folderSettings')}>
            <Icon name="settings" />
            {t('ocr.folderSettings')}
          </MenuItem>
        )}
        <MenuItem id="folder-permissions" textValue={t('permissions.openFolder')}>
          <Icon name="shield" />
          {t('permissions.openFolder')}
        </MenuItem>
      </Menu>
    </>
  );

  return (
    <div className="flex gap-6 min-h-0">
      <aside aria-labelledby="folders-heading" className="hidden lg:block w-64 shrink-0">
        <h2 id="folders-heading" className="label-mono text-muted m-0 mb-2 px-1">
          {t('browse.folders')}
        </h2>
        <div className="bg-surface border border-subtle rounded-card p-1">
          <FolderTree
            rootId={rootId}
            rootName={root.data.name}
            currentId={current.id}
            pathIds={current.ancestors.map((a) => a.id)}
            onDropItems={dropOnFolder}
          />
        </div>
      </aside>

      <div
        className="flex-1 min-w-0 relative"
        data-testid="browse-drop-area"
        onDragOver={(e) => {
          if (canCreate && hasFiles(e.dataTransfer)) {
            e.preventDefault();
            setFileDrag(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileDrag(false);
        }}
        onDrop={(e) => {
          if (!canCreate || !hasFiles(e.dataTransfer)) return;
          e.preventDefault();
          setFileDrag(false);
          void readDropped(e.dataTransfer).then((files) => files.length && setDialog({ kind: 'upload', files }));
        }}
      >
        {fileDrag && (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded-card border-2 border-dashed border-ink bg-selected/80 pointer-events-none">
            <p className="m-0 text-ink font-semibold">{t('upload.dropOnFolder', { folder: current.name })}</p>
          </div>
        )}
        <PageHeader
          title={current.name}
          documentTitle={`${t('browse.title')}: ${current.name}`}
          before={<Breadcrumbs aria-label={t('browse.breadcrumbs')} items={crumbs} />}
          actions={<div className="flex flex-wrap gap-2">{actions}</div>}
        />
        {children.isPending ? (
          <Spinner label={t('browse.loadingFolder')} />
        ) : items.length === 0 ? (
          <div className="bg-surface border border-subtle rounded-card">
            <EmptyState title={t('browse.emptyTitle')} description={canCreate ? t('browse.emptyBody') : t('browse.emptyReadOnly')} />
          </div>
        ) : (
          <div className="flex gap-4 items-start">
            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <p className="m-0 text-muted" aria-live="polite">
                {t('browse.itemCount', { count: items.length })}
                {selectedIds.length > 1 && ` · ${t('browse.selectedCount', { count: selectedIds.length })}`}
              </p>
              <DataTable
                aria-label={t('browse.contents', { name: current.name })}
                columns={columns}
                rows={items}
                getRowId={(r) => r.id}
                getRowText={(r) => r.name}
                sortGroup={(r) => (r.kind === 'folder' ? 0 : 1)}
                sortDescriptor={sort}
                onSortChange={(s) => updateSearch({ sort: String(s.column), dir: s.direction === 'descending' ? 'desc' : 'asc' })}
                selectionMode="multiple"
                selectedKeys={selection}
                onSelectionChange={(keys) => {
                  setSelection(keys);
                  const ids = keys === 'all' ? [] : [...keys].map(String);
                  updateSearch({ sel: ids.length === 1 ? ids[0]! : null }, true);
                }}
                onRowAction={(id) => {
                  const item = items.find((i) => i.id === id);
                  if (item) open(item);
                }}
                onRowKeyDown={(e, id) => {
                  const item = items.find((i) => i.id === id);
                  if (!item) return;
                  if (e.key === 'F2' && canEditMeta(item) && !guard(item, 'editMetadata')) {
                    e.preventDefault();
                    setDialog({ kind: 'rename', item });
                  }
                  if (e.key === 'Delete') {
                    const targets = selectedIds.includes(id) ? selectedItems : [item];
                    if (targets.every((i) => has(i, 'delete')) && !guard(targets, 'delete')) {
                      e.preventDefault();
                      setDialog({ kind: 'trash', items: targets.map(toOp) });
                    }
                  }
                }}
                dragAndDropHooks={dragAndDropHooks}
                visibleColumns={visibleColumns}
                onVisibleColumnsChange={(ids) => {
                  setVisibleColumns(ids);
                  localStorage.setItem(COLUMNS_KEY, JSON.stringify(ids));
                }}
                columnChooserLabel={t('browse.chooseColumns')}
                height="calc(100vh - 17rem)"
                getRowClassName={(r) => (r.status === 'failed' ? 'text-muted' : undefined)}
              />
              {children.hasNextPage && (
                <div className="flex justify-center">
                  <Button onPress={() => void children.fetchNextPage()} isPending={children.isFetchingNextPage}>
                    {t('browse.loadMore')}
                  </Button>
                </div>
              )}
            </div>
            <aside aria-labelledby="details-heading" className="hidden xl:block w-72 shrink-0 bg-surface border border-subtle rounded-card p-4">
              <h2 id="details-heading" className="label-mono text-muted m-0 mb-3">
                {t('browse.details')}
              </h2>
              <DetailsPanel
                item={single}
                folderName={current.name}
                folderPath={current.path}
                onOpen={open}
                onPermissions={(i) => setDialog({ kind: 'permissions', target: { kind: i.kind, id: i.id, name: i.name } })}
              />
            </aside>
          </div>
        )}
      </div>

      {dialog?.kind === 'new-folder' && (
        <NewFolderDialog
          parentId={current.id}
          onClose={() => setDialog(null)}
          onCreated={(f) => {
            setDialog(null);
            setSelection(new Set([f.id]));
            updateSearch({ sel: f.id }, true);
          }}
        />
      )}
      {dialog?.kind === 'upload' && (
        <UploadDialog folderId={current.id} folderName={current.name} pathIds={pathIds} initialFiles={dialog.files} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'ocr' && <FolderOcrDialog folderId={current.id} folderName={current.name} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'rename' && <RenameDialog item={dialog.item} parentId={current.id} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'move' && (
        <MoveDialog
          items={dialog.items}
          fromFolderId={current.id}
          pathIds={pathIds}
          onClose={() => setDialog(null)}
          onMove={(target) => {
            const moving = dialog.items;
            setDialog(null);
            setSelection(new Set());
            updateSearch({ sel: null }, true);
            // Several documents go through POST /operations (one progress toast); anything else one by one.
            if (moving.length > 1 && moving.every((i) => i.kind === 'document')) void bulk.run('move', moving, current.id, target);
            else void ops.move(moving, current.id, target);
          }}
        />
      )}
      {dialog?.kind === 'trash' && (
        <TrashDialog
          items={dialog.items}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const trashing = dialog.items;
            setDialog(null);
            setSelection(new Set());
            updateSearch({ sel: null }, true);
            if (trashing.length > 1 && trashing.every((i) => i.kind === 'document')) void bulk.run('trash', trashing, current.id);
            else void ops.trash(trashing, current.id);
          }}
        />
      )}
      {bulk.dialog}
      {dialog?.kind === 'permissions' && (
        <PermissionsDialog
          kind={dialog.target.kind}
          id={dialog.target.id}
          name={dialog.target.name}
          parentId={dialog.target.id === current.id ? current.parentId : current.id}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
