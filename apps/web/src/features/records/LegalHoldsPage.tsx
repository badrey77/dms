import {
  createLegalHold,
  etagOf,
  getListHeldItemsQueryKey,
  getListLegalHoldsQueryKey,
  listDocuments,
  listHeldItems,
  listLegalHolds,
  listSavedSearches,
  reconcileLegalHold,
  releaseLegalHold,
  savedSearchesQueryKey,
  updateLegalHold,
  type HoldScope,
  type LegalHoldOutput,
} from '@dms/api-client';
import {
  Banner,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Icon,
  Option,
  Select,
  Spinner,
  StatusPill,
  TextAreaField,
  TextField,
  useToast,
  type DataTableColumn,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { FolderPicker } from '../files/FolderPicker';

interface Named {
  id: string;
  name: string;
  /** Display path, for folders and documents. */
  path?: string;
}
interface ScopeDraft {
  folders: Named[];
  searches: Named[];
  documents: Named[];
}

const draftOf = (h: LegalHoldOutput | null): ScopeDraft => ({
  folders: (h?.scopeLabels.folders ?? []).map((f) => ({ id: f.id, name: f.name, path: f.path })),
  searches: (h?.scopeLabels.searches ?? []).map((s) => ({ id: s.id, name: s.name })),
  documents: (h?.scopeLabels.documents ?? []).map((d) => ({ id: d.id, name: d.name })),
});

const scopeOf = (d: ScopeDraft): HoldScope => ({
  folders: d.folders.map((f) => ({ id: f.id, recursive: true })),
  searches: d.searches.map((s) => ({ id: s.id })),
  documents: d.documents.map((x) => x.id),
});

function Chips({ label, items, onRemove }: { label: string; items: Named[]; onRemove: (id: string) => void }) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  return (
    <ul className="m-0 p-0 list-none flex flex-wrap gap-2" aria-label={label}>
      {items.map((i) => (
        <li key={i.id} className="inline-flex items-center gap-1 ps-2 border border-subtle rounded-full text-sm">
          <bdi>{i.path || i.name}</bdi>
          <Button variant="ghost" className="h-6 px-1" onPress={() => onRemove(i.id)} aria-label={t('records.holds.removeFromScope', { name: i.name })}>
            <Icon name="close" size={12} />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** The scope builder: folders (recursive), saved searches and explicit documents. */
function ScopeBuilder({ draft, onChange }: { draft: ScopeDraft; onChange: (d: ScopeDraft) => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<'folder' | 'search' | 'document'>('folder');
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const saved = useQuery({ queryKey: savedSearchesQueryKey, queryFn: ({ signal }) => listSavedSearches(signal), enabled: kind === 'search' });
  const found = useQuery({
    queryKey: ['/api/v1/documents', 'hold-scope', submitted],
    queryFn: ({ signal }) => listDocuments({ q: submitted, limit: 8 }, undefined, signal),
    enabled: kind === 'document' && submitted.length > 0,
  });
  const has = (list: Named[], id: string) => list.some((x) => x.id === id);

  return (
    <fieldset className="m-0 p-0 border-0 flex flex-col gap-3">
      <legend className="text-sm font-medium text-ink mb-1">{t('records.holds.scope')}</legend>
      <p className="m-0 text-xs text-muted">{t('records.holds.scopeHint')}</p>
      <Chips label={t('records.holds.scopeFolders')} items={draft.folders} onRemove={(id) => onChange({ ...draft, folders: draft.folders.filter((x) => x.id !== id) })} />
      <Chips label={t('records.holds.scopeSearches')} items={draft.searches} onRemove={(id) => onChange({ ...draft, searches: draft.searches.filter((x) => x.id !== id) })} />
      <Chips label={t('records.holds.scopeDocuments')} items={draft.documents} onRemove={(id) => onChange({ ...draft, documents: draft.documents.filter((x) => x.id !== id) })} />
      <Select label={t('records.holds.addTo')} selectedKey={kind} onSelectionChange={(k) => setKind(String(k) as typeof kind)}>
        <Option id="folder" textValue={t('records.holds.kindFolder')}>
          {t('records.holds.kindFolder')}
        </Option>
        <Option id="search" textValue={t('records.holds.kindSearch')}>
          {t('records.holds.kindSearch')}
        </Option>
        <Option id="document" textValue={t('records.holds.kindDocument')}>
          {t('records.holds.kindDocument')}
        </Option>
      </Select>
      {kind === 'folder' && (
        <div className="max-h-48 overflow-auto border border-subtle rounded-control p-1">
          <FolderPicker
            label={t('records.holds.kindFolder')}
            selected={null}
            requireRight="readMeta"
            onSelect={(f) => !has(draft.folders, f.id) && onChange({ ...draft, folders: [...draft.folders, { id: f.id, name: f.name, path: f.name }] })}
          />
        </div>
      )}
      {kind === 'search' &&
        (saved.isPending ? (
          <Spinner label={t('app.loading')} />
        ) : saved.data?.items.length ? (
          <ul className="m-0 p-0 list-none flex flex-col gap-1" aria-label={t('records.holds.kindSearch')}>
            {saved.data.items.map((s) => (
              <li key={s.id} className="flex items-center gap-2">
                <bdi className="flex-1">{s.name}</bdi>
                <Button isDisabled={has(draft.searches, s.id)} onPress={() => onChange({ ...draft, searches: [...draft.searches, { id: s.id, name: s.name }] })} aria-label={t('records.holds.add', { name: s.name })}>
                  {t('records.holds.addShort')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-sm text-muted">{t('records.holds.noSavedSearches')}</p>
        ))}
      {kind === 'document' && (
        <div className="flex flex-col gap-2">
          <div className="flex items-end gap-2">
            <TextField label={t('records.holds.findDocument')} value={query} onChange={setQuery} className="flex-1" />
            <Button onPress={() => setSubmitted(query.trim())}>{t('records.holds.find')}</Button>
          </div>
          {found.isFetching ? (
            <Spinner label={t('app.loading')} />
          ) : (
            submitted && (
              <ul className="m-0 p-0 list-none flex flex-col gap-1" aria-label={t('records.holds.kindDocument')}>
                {(found.data?.items ?? []).map((d) => (
                  <li key={d.id} className="flex items-center gap-2">
                    <bdi className="flex-1">{d.name}</bdi>
                    <Button isDisabled={has(draft.documents, d.id)} onPress={() => onChange({ ...draft, documents: [...draft.documents, { id: d.id, name: d.name }] })} aria-label={t('records.holds.add', { name: d.name })}>
                      {t('records.holds.addShort')}
                    </Button>
                  </li>
                ))}
                {found.data && found.data.items.length === 0 && <li className="text-sm text-muted">{t('records.holds.noDocuments')}</li>}
              </ul>
            )
          )}
        </div>
      )}
    </fieldset>
  );
}

/** New / Edit hold: name, description and the scope. */
function HoldDialog({ hold, onClose }: { hold: LegalHoldOutput | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [name, setName] = useState(hold?.name ?? '');
  const [description, setDescription] = useState(hold?.description ?? '');
  const [draft, setDraft] = useState<ScopeDraft>(draftOf(hold));
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, scope: scopeOf(draft) };
      return hold ? updateLegalHold(hold.id, body, { headers: { 'If-Match': etagOf(hold.rowVersion) } }) : createLegalHold(body);
    },
    onSuccess: async (h) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/legal-holds'] });
      await qc.invalidateQueries({ queryKey: ['/api/v1/folders'] });
      toast({ tone: 'success', title: hold ? t('records.holds.savedToast', { name: h.name }) : t('records.holds.createdToast', { name: h.name, count: h.itemCount }) });
      onClose();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError(t('records.holds.nameRequired'));
    if (draft.folders.length + draft.searches.length + draft.documents.length === 0) return setError(t('records.holds.scopeRequired'));
    setError(null);
    save.mutate();
  };
  return (
    <Dialog title={hold ? t('records.holds.editTitle', { name: hold.name }) : t('records.holds.newTitle')} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <TextField label={t('records.holds.name')} value={name} onChange={setName} isRequired isInvalid={!!error && !name.trim()} errorMessage={!name.trim() ? (error ?? undefined) : undefined} />
        <TextAreaField label={t('records.holds.description')} value={description} onChange={setDescription} />
        <ScopeBuilder draft={draft} onChange={setDraft} />
        {error && name.trim() && (
          <p className="m-0 text-sm text-danger" role="alert">
            {error}
          </p>
        )}
        {save.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {hold ? t('records.holds.save') : t('records.holds.create')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Release: a reason is required (audited); the documents held by nothing else become deletable. */
function ReleaseDialog({ hold, onClose }: { hold: LegalHoldOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState(false);
  const release = useMutation({
    mutationFn: () => releaseLegalHold(hold.id, { reason: reason.trim() }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/legal-holds'] });
      await qc.invalidateQueries({ queryKey: ['/api/v1/folders'] });
      toast({ tone: 'success', title: t('records.holds.releasedToast', { name: hold.name }) });
      onClose();
    },
  });
  return (
    <Dialog title={t('records.holds.releaseTitle', { name: hold.name })} isOpen onOpenChange={(o) => !o && onClose()}>
      <form
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!reason.trim()) return setError(true);
          release.mutate();
        }}
      >
        <p className="m-0 text-sm text-fg">{t('records.holds.releaseBody', { count: hold.itemCount })}</p>
        <TextAreaField
          label={t('records.holds.releaseReason')}
          value={reason}
          onChange={(v) => {
            setReason(v);
            setError(false);
          }}
          isRequired
          isInvalid={error}
          errorMessage={error ? t('records.holds.releaseReasonRequired') : undefined}
        />
        {release.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(release.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={release.isPending}>
            {t('records.holds.release')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Held items (paged, only what the caller may read; the rest is counted as hidden). */
function ItemsDialog({ hold, onClose }: { hold: LegalHoldOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const params = { limit: 25, ...(cursor ? { cursor } : {}) };
  const items = useQuery({ queryKey: [...getListHeldItemsQueryKey(hold.id), params], queryFn: ({ signal }) => listHeldItems(hold.id, params, undefined, signal) });
  return (
    <Dialog
      title={t('records.holds.itemsTitle', { name: hold.name })}
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => <Button onPress={close}>{t('items.close')}</Button>}
    >
      {items.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : items.error ? (
        <Banner tone="danger">{problemMessage(items.error, t)}</Banner>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-sm text-fg" data-testid="held-total">
            {t('records.holds.itemsTotal', { count: items.data.total })}
            {items.data.hidden > 0 ? ` ${t('records.holds.itemsHidden', { count: items.data.hidden })}` : ''}
          </p>
          <table className="w-full text-sm border-collapse" data-testid="held-items">
            <caption className="sr-only">{t('records.holds.itemsTitle', { name: hold.name })}</caption>
            <thead>
              <tr className="text-muted">
                <th scope="col" className="py-1 pe-3 font-medium text-start">{t('records.impact.document')}</th>
                <th scope="col" className="py-1 pe-3 font-medium text-start">{t('records.impact.folder')}</th>
                <th scope="col" className="py-1 font-medium text-start">{t('records.holds.itemSource')}</th>
              </tr>
            </thead>
            <tbody>
              {items.data.items.map((i) => (
                <tr key={i.documentId} className="border-t border-subtle">
                  <th scope="row" className="py-1 pe-3 text-start font-medium text-ink"><bdi>{i.name}</bdi></th>
                  <td className="py-1 pe-3 text-fg"><bdi dir="ltr">{i.folderPath}</bdi></td>
                  <td className="py-1 text-fg">{t(`records.holds.source.${i.source}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex gap-2">
            <Button isDisabled={cursors.length === 1} onPress={() => setCursors((c) => c.slice(0, -1))}>
              {t('records.holds.previous')}
            </Button>
            <Button isDisabled={!items.data.nextCursor} onPress={() => setCursors((c) => [...c, items.data.nextCursor ?? undefined])}>
              {t('records.holds.next')}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/** Records → Legal holds S22 (`records.legal_hold`): list, New / Edit with the scope builder, held items, Release, Reconcile now. */
export function LegalHoldsPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('records.legal_hold');
  const qc = useQueryClient();
  const { toast } = useToast();
  const [editing, setEditing] = useState<LegalHoldOutput | 'new' | null>(null);
  const [releasing, setReleasing] = useState<LegalHoldOutput | null>(null);
  const [viewing, setViewing] = useState<LegalHoldOutput | null>(null);
  const params = { limit: 200 };
  const list = useQuery({ queryKey: getListLegalHoldsQueryKey(params), queryFn: ({ signal }) => listLegalHolds(params, undefined, signal), enabled: allowed || access.isLoading });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium' }), [i18n.language]);
  const reconcile = useMutation({
    mutationFn: (h: LegalHoldOutput) => reconcileLegalHold(h.id),
    onSuccess: async (r, h) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/legal-holds'] });
      toast({ tone: 'success', title: t('records.holds.reconciledToast', { name: h.name, count: r.items }) });
    },
    onError: (e, h) => toast({ tone: 'danger', title: t('records.holds.reconcileFailed', { name: h.name }), description: problemMessage(e, t) }),
  });

  const columns = useMemo<DataTableColumn<LegalHoldOutput>[]>(
    () => [
      { id: 'name', header: t('records.holds.name'), isRowHeader: true, sortValue: (h) => h.name, cell: (h) => <bdi className="font-medium text-ink">{h.name}</bdi> },
      {
        id: 'scope',
        header: t('records.holds.scope'),
        cell: (h) => t('records.holds.scopeSummary', { folders: h.scope.folders.length, searches: h.scope.searches.length, documents: h.scope.documents.length }),
      },
      { id: 'items', header: t('records.holds.items'), sortValue: (h) => h.itemCount, cell: (h) => <span data-testid="hold-count">{h.itemCount}</span> },
      {
        id: 'status',
        header: t('records.holds.status'),
        cell: (h) =>
          h.status === 'active' ? (
            <StatusPill tone="records" icon="shield" className="normal-case">{t('records.holds.active')}</StatusPill>
          ) : (
            <StatusPill className="normal-case">{t('records.holds.released')}</StatusPill>
          ),
      },
      {
        id: 'created',
        header: t('records.holds.created'),
        sortValue: (h) => h.createdAt,
        cell: (h) => t('records.holds.createdBy', { date: date.format(new Date(h.createdAt)), who: h.createdBy?.displayName ?? '' }),
      },
      {
        id: 'releasedAt',
        header: t('records.holds.releasedColumn'),
        cell: (h) => (h.releasedAt ? t('records.holds.releasedOn', { date: date.format(new Date(h.releasedAt)) }) : '—'),
      },
      {
        id: 'actions',
        header: t('records.holds.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (h) => (
          <span className="flex flex-wrap gap-2">
            <Button onPress={() => setViewing(h)} aria-label={t('records.holds.viewItems', { name: h.name })}>
              {t('records.holds.viewItemsShort')}
            </Button>
            {h.status === 'active' && (
              <>
                <Button onPress={() => setEditing(h)} aria-label={t('records.holds.edit', { name: h.name })}>
                  <Icon name="pencil" />
                  {t('records.holds.editShort')}
                </Button>
                <Button onPress={() => reconcile.mutate(h)} isDisabled={reconcile.isPending} aria-label={t('records.holds.reconcile', { name: h.name })}>
                  {t('records.holds.reconcileShort')}
                </Button>
                <Button onPress={() => setReleasing(h)} aria-label={t('records.holds.releaseFor', { name: h.name })}>
                  {t('records.holds.release')}
                </Button>
              </>
            )}
          </span>
        ),
      },
    ],
    [t, date, reconcile],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('records.holds.title')}
        actions={
          <Button variant="primary" onPress={() => setEditing('new')}>
            <Icon name="plus" />
            {t('records.holds.new')}
          </Button>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('records.holds.intro')}</p>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="shield" title={t('records.holds.emptyTitle')} description={t('records.holds.emptyBody')} />
        </div>
      ) : (
        <DataTable aria-label={t('records.holds.title')} columns={columns} rows={list.data.items} getRowId={(h) => h.id} getRowText={(h) => h.name} defaultSortDescriptor={{ column: 'created', direction: 'descending' }} />
      )}
      {editing && <HoldDialog hold={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {releasing && <ReleaseDialog hold={releasing} onClose={() => setReleasing(null)} />}
      {viewing && <ItemsDialog hold={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
