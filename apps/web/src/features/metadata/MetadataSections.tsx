import {
  LINK_TYPES,
  createDocumentLink,
  createTag,
  deleteDocumentLink,
  getDocumentMetadata,
  getMetadataHistory,
  isApiError,
  linksQueryKey,
  listDocumentLinks,
  metadataHistoryQueryKey,
  metadataQueryKey,
  putDocumentTags,
  searchDocumentsByName,
  searchTags,
  type DocumentMetadata,
  type DocumentNameHit,
  type LinkType,
  type MetadataChange,
  type MetadataHistoryEntry,
  type Tag,
  type TemplateField,
  type WithEtag,
} from '@dms/api-client';
import { Banner, Button, ComboBox, Dialog, EmptyState, Icon, IconButton, Link, Option, Select, Spinner, formatFieldValue, useToast } from '@dms/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { documentHref } from '../viewer/paths';
import { afterMetadataWrite, useFormMessages } from './queries';

/** Debounced value (autocomplete requests). */
function useDebounced<T>(value: T, ms = 150): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

const sectionTitle = 'm-0 mb-2 label-mono text-muted flex items-center gap-1.5';

/* ------------------------------------------------------------------ tags (T4.03) */

type TagChange = { add: Tag } | { remove: string };

const CREATE = '__create__';

/**
 * The document's tags: chips with a remove button, and an autocomplete (`GET /tags?q=`) that adds an existing tag
 * or creates a new one (`POST /tags`). The set is saved with If-Match; when someone changed the document meanwhile
 * (412) the change is replayed once on the fresh set, since adding or removing one tag cannot clash.
 */
export function TagsSection({ documentId, meta, canEdit }: { documentId: string; meta: WithEtag<DocumentMetadata>; canEdit: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [input, setInput] = useState('');
  // Remounted after each change: closes the suggestions and resets the combobox; focus goes back to its input.
  const [resetKey, setResetKey] = useState(0);
  const addRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (resetKey > 0) addRef.current?.querySelector('input')?.focus();
  }, [resetKey]);
  const q = useDebounced(input.trim());
  const suggestions = useQuery({ queryKey: ['/api/v1/tags', q], queryFn: ({ signal }) => searchTags(q, signal), enabled: canEdit, staleTime: 10_000 });
  const current = meta.data.tags;

  const save = useMutation({
    mutationFn: async (change: TagChange) => {
      const apply = (tags: Tag[]) =>
        'add' in change ? [...new Set([...tags.map((x) => x.id), change.add.id])] : tags.map((x) => x.id).filter((id) => id !== change.remove);
      const base = qc.getQueryData<WithEtag<DocumentMetadata>>(metadataQueryKey(documentId)) ?? meta;
      try {
        return await putDocumentTags(documentId, { tagIds: apply(base.data.tags) }, base.etag);
      } catch (e) {
        if (!isApiError(e) || e.status !== 412) throw e;
        const fresh = await getDocumentMetadata(documentId);
        return putDocumentTags(documentId, { tagIds: apply(fresh.data.tags) }, fresh.etag);
      }
    },
    onSuccess: async (result, change) => {
      await afterMetadataWrite(qc, documentId, result);
      toast({ tone: 'success', title: 'add' in change ? t('metadata.tags.added', { name: change.add.name }) : t('metadata.tags.removed') });
    },
    onError: (e) => toast({ tone: 'danger', title: t('metadata.tags.failed'), description: problemMessage(e, t) }),
    onSettled: (_r, _e, change) => {
      if ('add' in change) setResetKey((k) => k + 1);
    },
  });

  const add = useMutation({
    mutationFn: async (name: string) => {
      const existing = suggestions.data?.items.find((x) => x.name.toLowerCase() === name.toLowerCase());
      return existing ?? createTag(name);
    },
    onSuccess: (tag) => {
      setInput('');
      void qc.invalidateQueries({ queryKey: ['/api/v1/tags'] });
      save.mutate({ add: tag });
    },
    onError: (e) => toast({ tone: 'danger', title: t('metadata.tags.failed'), description: problemMessage(e, t) }),
  });

  const typed = input.trim();
  const items = useMemo(() => {
    const list: Array<{ id: string; name: string; create?: boolean }> = (suggestions.data?.items ?? [])
      .filter((x) => !current.some((c) => c.id === x.id))
      .map((x) => ({ id: x.id, name: x.name }));
    // "Create …" only once the suggestions for exactly this text are in, so an existing tag is never shadowed.
    const settled = q === typed && !suggestions.isFetching && !!suggestions.data;
    if (typed && settled && !(suggestions.data?.items ?? []).some((x) => x.name.toLowerCase() === typed.toLowerCase()) && !current.some((c) => c.name.toLowerCase() === typed.toLowerCase())) {
      list.push({ id: CREATE, name: typed, create: true });
    }
    return list;
  }, [suggestions.data, suggestions.isFetching, q, current, typed]);

  return (
    <section aria-labelledby="meta-tags">
      <h2 id="meta-tags" className={sectionTitle}>
        <Icon name="tag" size={14} />
        {t('metadata.tags.title')}
      </h2>
      {current.length === 0 ? (
        <p className="m-0 text-sm text-muted">{t('metadata.tags.none')}</p>
      ) : (
        <ul aria-label={t('metadata.tags.title')} className="m-0 p-0 list-none flex flex-wrap gap-1">
          {current.map((tag) => (
            <li key={tag.id} className="inline-flex items-center gap-1 pl-2 pr-0.5 h-6 rounded-control bg-primary-tint text-primary text-sm border border-primary">
              {tag.name}
              {canEdit && (
                <button
                  type="button"
                  aria-label={t('metadata.tags.remove', { name: tag.name })}
                  onClick={() => save.mutate({ remove: tag.id })}
                  disabled={save.isPending}
                  className="inline-flex items-center justify-center w-6 h-6 -my-px rounded-control text-primary hover:bg-surface cursor-pointer disabled:opacity-60"
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div ref={addRef} className="mt-2">
        <ComboBox
          key={resetKey}
          label={t('metadata.tags.add')}
          items={items}
          inputValue={input}
          onInputChange={setInput}
          menuTrigger="input"
          allowsEmptyCollection
          emptyText={suggestions.isFetching ? t('metadata.loading') : t('form.noMatch')}
          selectedKey={null}
          isDisabled={save.isPending || add.isPending}
          onSelectionChange={(key) => {
            if (key === null) return;
            const item = items.find((i) => i.id === key);
            if (!item) return;
            if (item.create) add.mutate(item.name);
            else {
              setInput('');
              save.mutate({ add: { id: item.id, name: item.name } });
            }
          }}
          onKeyDown={(e) => {
            // Enter on a typed name with no option highlighted: add (or create) that tag.
            if (e.key === 'Enter' && typed && !(e.target as HTMLInputElement).getAttribute('aria-activedescendant')) add.mutate(typed);
          }}
        >
          {(item) => (
            <Option id={item.id} textValue={item.create ? t('metadata.tags.create', { name: item.name }) : item.name}>
              {item.create ? (
                <>
                  <Icon name="plus" size={14} />
                  {t('metadata.tags.create', { name: item.name })}
                </>
              ) : (
                item.name
              )}
            </Option>
          )}
        </ComboBox>
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ links (T4.04) */

function AddLinkDialog({ documentId, onClose }: { documentId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [input, setInput] = useState('');
  const [target, setTarget] = useState<DocumentNameHit | null>(null);
  const [type, setType] = useState<LinkType>('related');
  const q = useDebounced(input.trim());
  const hits = useQuery({
    queryKey: ['/api/v1/documents', { q }],
    queryFn: ({ signal }) => searchDocumentsByName(q, signal),
    enabled: q.length > 0 && q !== target?.name,
    staleTime: 10_000,
  });
  const items = useMemo(() => {
    const list = (hits.data?.items ?? []).filter((h) => h.id !== documentId);
    return target && !list.some((h) => h.id === target.id) ? [target, ...list] : list;
  }, [hits.data, documentId, target]);
  const create = useMutation({
    mutationFn: () => createDocumentLink(documentId, { targetId: target!.id, type }),
    onSuccess: async (link) => {
      await afterMetadataWrite(qc, documentId);
      toast({ tone: 'success', title: t('metadata.links.added', { name: link.document.name }) });
      onClose();
    },
  });

  return (
    <Dialog
      title={t('metadata.links.addTitle')}
      isOpen
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close}>{t('items.cancel')}</Button>
          <Button variant="primary" isDisabled={!target} isPending={create.isPending} onPress={() => create.mutate()}>
            {t('metadata.links.addConfirm')}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-4">
        <ComboBox
          label={t('metadata.links.document')}
          description={t('metadata.links.documentHelp')}
          items={items}
          inputValue={input}
          onInputChange={(v) => {
            setInput(v);
            if (target && v !== target.name) setTarget(null);
          }}
          selectedKey={target?.id ?? null}
          onSelectionChange={(key) => {
            const hit = items.find((h) => h.id === key) ?? null;
            setTarget(hit);
            if (hit) setInput(hit.name);
          }}
          menuTrigger="input"
          allowsEmptyCollection
          emptyText={hits.isFetching ? t('metadata.loading') : t('form.noMatch')}
        >
          {(h) => (
            <Option id={h.id} textValue={h.name}>
              <span className="flex flex-col">
                <span>{h.name}</span>
                <span className="text-xs text-muted">{h.folderPath || '/'}</span>
              </span>
            </Option>
          )}
        </ComboBox>
        <Select label={t('metadata.links.type')} selectedKey={type} onSelectionChange={(k) => k && setType(k as LinkType)}>
          {LINK_TYPES.map((lt) => (
            <Option key={lt} id={lt} textValue={t(`metadata.links.types.${lt}`)}>
              {t(`metadata.links.types.${lt}`)}
            </Option>
          ))}
        </Select>
        {create.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(create.error, t)}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}

/** Links of the document, both directions (only those whose other end the caller can read); add and remove. */
export function LinksSection({ documentId, canEdit }: { documentId: string; canEdit: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const links = useQuery({ queryKey: linksQueryKey(documentId), queryFn: ({ signal }) => listDocumentLinks(documentId, signal) });
  const remove = useMutation({
    mutationFn: (linkId: string) => deleteDocumentLink(documentId, linkId),
    onSuccess: async () => {
      await afterMetadataWrite(qc, documentId);
      toast({ tone: 'success', title: t('metadata.links.removed') });
    },
    onError: (e) => toast({ tone: 'danger', title: t('metadata.links.failed'), description: problemMessage(e, t) }),
  });
  const items = links.data?.items ?? [];

  return (
    <section aria-labelledby="meta-links">
      <div className="flex items-center justify-between gap-2 mb-2">
        <h2 id="meta-links" className={sectionTitle.replace('mb-2', 'mb-0')}>
          <Icon name="link" size={14} />
          {t('metadata.links.title')}
        </h2>
        {canEdit && (
          <Button onPress={() => setAdding(true)}>
            <Icon name="plus" />
            {t('metadata.links.add')}
          </Button>
        )}
      </div>
      {links.isPending ? (
        <Spinner label={t('metadata.loading')} />
      ) : links.error ? (
        <Banner tone="danger">{problemMessage(links.error, t)}</Banner>
      ) : items.length === 0 ? (
        <p className="m-0 text-sm text-muted">{t('metadata.links.none')}</p>
      ) : (
        <ul aria-label={t('metadata.links.title')} className="m-0 p-0 list-none flex flex-col gap-1">
          {items.map((l) => (
            <li key={l.id} className="flex items-center gap-2 text-sm min-h-8">
              <span className="flex flex-col min-w-0 flex-1">
                <span className="text-xs text-muted">{t(`metadata.links.${l.direction}`, { type: t(`metadata.links.types.${l.type}`) })}</span>
                <Link href={documentHref(l.document.id)} className="truncate">
                  {l.document.name}
                </Link>
              </span>
              {canEdit && (
                <IconButton
                  aria-label={t('metadata.links.remove', { name: l.document.name })}
                  variant="ghost"
                  onPress={() => remove.mutate(l.id)}
                  isDisabled={remove.isPending}
                >
                  <Icon name="trash" />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && <AddLinkDialog documentId={documentId} onClose={() => setAdding(false)} />}
    </section>
  );
}

/* ------------------------------------------------------------------ history (T4.05) */

function ChangeLine({ change, field }: { change: MetadataChange; field: TemplateField | undefined }) {
  const { t, i18n } = useTranslation();
  const messages = useFormMessages();
  const fmt = (v: MetadataChange['before']) => formatFieldValue(field ?? null, v, i18n.language, messages);
  const label = change.field === '$template' ? t('metadata.template') : change.field === '$tags' ? t('metadata.tags.title') : change.field === '$links' ? t('metadata.links.title') : change.label;
  return (
    <div className="contents">
      <dt className="font-medium text-ink">{label}</dt>
      <dd className="m-0 break-words" data-testid="history-change">
        <span className={change.before == null ? 'text-muted' : 'line-through decoration-muted'}>{fmt(change.before)}</span>
        <span aria-hidden="true" className="mx-1 text-muted">
          →
        </span>
        <span className="sr-only"> {t('metadata.history.to')} </span>
        <span className={change.after == null ? 'text-muted' : 'text-ink font-medium'}>{fmt(change.after)}</span>
      </dd>
    </div>
  );
}

/** `GET /documents/{id}/metadata/history`: field, before → after, who, when; newest first, paged. */
export function HistoryView({ documentId, fields }: { documentId: string; fields: readonly TemplateField[] }) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const history = useInfiniteQuery({
    queryKey: metadataHistoryQueryKey(documentId),
    queryFn: ({ pageParam, signal }) => getMetadataHistory(documentId, { cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const byKey = new Map(fields.map((f) => [f.key, f]));
  if (history.isPending) return <Spinner label={t('metadata.history.loading')} />;
  if (history.error) return <Banner tone="danger">{problemMessage(history.error, t)}</Banner>;
  const entries: MetadataHistoryEntry[] = history.data.pages.flatMap((p) => p.items);
  if (entries.length === 0) return <EmptyState icon="history" headingLevel={2} title={t('metadata.history.empty')} />;
  return (
    <div className="flex flex-col gap-3">
      <ol aria-label={t('metadata.history.list')} className="m-0 p-0 list-none flex flex-col gap-3">
        {entries.map((e) => (
          <li key={e.id} className="border-l-2 border-subtle pl-3">
            <p className="m-0 text-sm">
              <span className="font-semibold text-ink" data-testid="history-action">
                {t(`metadata.history.actions.${e.action.replace('.', '_')}`, { defaultValue: e.action })}
              </span>
            </p>
            <p className="m-0 text-xs text-muted">
              <span data-testid="history-actor">{e.actor?.displayName ?? t('activity.system')}</span> · <time dateTime={e.at}>{date.format(new Date(e.at))}</time>
            </p>
            <dl className="m-0 mt-1 grid grid-cols-[minmax(4rem,max-content)_1fr] gap-x-3 gap-y-0.5 text-sm">
              {e.changes.map((c, i) => (
                <ChangeLine key={`${c.field}-${i}`} change={c} field={byKey.get(c.field)} />
              ))}
            </dl>
          </li>
        ))}
      </ol>
      {history.hasNextPage && (
        <Button onPress={() => void history.fetchNextPage()} isPending={history.isFetchingNextPage}>
          {t('activity.loadMore')}
        </Button>
      )}
    </div>
  );
}
