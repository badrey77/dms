import { getListFolderChildrenQueryOptions, splitSnippet, useGetRootFolder, type SearchFacet, type FacetFilters } from '@dms/api-client';
import { Button, Checkbox, Dialog, Spinner, Tree, TreeItem } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { Key, Selection } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';

/**
 * A highlight snippet: plain text with the server's `<mark>` / `</mark>` markers turned into <mark> elements.
 * Every part is rendered as a React text node, so markup in a document's text is shown, never injected.
 */
export function Snippet({ text }: { text: string }) {
  // dir="auto" + isolation: an Arabic snippet reads right to left inside a left-to-right row (and the other way round).
  return (
    <bdi dir="auto">
      {splitSnippet(text).map((p, i) =>
        p.marked ? (
          <mark key={i} className="bg-highlight text-ink rounded-[2px] px-px">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </bdi>
  );
}

const SHOW = 8;

function FacetGroup({ facet, selected, onChange }: { facet: SearchFacet; selected: string[]; onChange: (values: string[]) => void }) {
  const { t, i18n } = useTranslation();
  const [all, setAll] = useState(false);
  const nf = new Intl.NumberFormat(intlLocale(i18n.language));
  const legend = t(`search.facets.${facet.key}`, { defaultValue: facet.label });
  const values = all ? facet.values : facet.values.slice(0, SHOW);
  const id = `facet-${facet.key.replace(/\W/g, '-')}`;
  return (
    <fieldset className="m-0 p-0 border-0 flex flex-col gap-1" data-testid={id}>
      <legend className="mb-1 label-mono text-muted">{legend}</legend>
      {facet.kind === 'multi' ? (
        values.map((v) => (
          <Checkbox
            key={v.value}
            isSelected={selected.includes(v.value)}
            onChange={(on) => onChange(on ? [...selected, v.value] : selected.filter((x) => x !== v.value))}
          >
            <span className="flex gap-1">
              <span>{v.label}</span>
              <span className="text-muted tabular-nums">({nf.format(v.count)})</span>
            </span>
          </Checkbox>
        ))
      ) : (
        <>
          {[{ value: '', label: t('search.facets.any'), count: null as number | null }, ...values].map((v) => (
            <label key={v.value || 'any'} className="flex items-center gap-2 min-h-8 text-sm text-ink cursor-pointer">
              <input
                type="radio"
                name={id}
                value={v.value}
                checked={v.value ? selected.includes(v.value) : selected.length === 0}
                onChange={() => onChange(v.value ? [v.value] : [])}
                className="w-4 h-4 accent-[var(--color-ink)]"
              />
              <span>{t(`search.modified.${v.value}`, { defaultValue: v.label })}</span>
              {v.count !== null && <span className="text-muted tabular-nums">({nf.format(v.count)})</span>}
            </label>
          ))}
        </>
      )}
      {facet.values.length > SHOW && (
        <Button variant="ghost" className="self-start" onPress={() => setAll((a) => !a)} aria-expanded={all}>
          {all ? t('search.facets.showLess') : t('search.facets.showMore', { count: facet.values.length - SHOW })}
        </Button>
      )}
    </fieldset>
  );
}

/**
 * FacetPanel (T5.41): one fieldset / legend group per facet with counts, and Clear all. Ticking a value keeps the
 * focus on it (the groups stay mounted while the next page loads; SC 3.2.2); the result count is announced by the
 * page's status region.
 */
export function FacetPanel({ facets, filters, onChange }: { facets: SearchFacet[]; filters: FacetFilters; onChange: (filters: FacetFilters) => void }) {
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const active = Object.values(filters).some((v) => v.length > 0);
  return (
    <section aria-labelledby="facets-heading" className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h2 id="facets-heading" ref={heading} tabIndex={-1} className="m-0 text-sm font-semibold text-ink outline-none">
          {t('search.facets.title')}
        </h2>
        <Button
          variant="ghost"
          isDisabled={!active}
          onPress={() => {
            onChange({});
            heading.current?.focus();
          }}
        >
          {t('search.facets.clearAll')}
        </Button>
      </div>
      {facets.length === 0 ? (
        <p className="m-0 text-sm text-muted">{t('search.facets.none')}</p>
      ) : (
        facets.map((f) => <FacetGroup key={f.key} facet={f} selected={filters[f.key] ?? []} onChange={(values) => onChange({ ...filters, [f.key]: values })} />)
      )}
    </section>
  );
}

function ScopeNode({ id, name, expanded }: { id: string; name: string; expanded: Set<Key> }) {
  const { t } = useTranslation();
  const isExpanded = expanded.has(id);
  const children = useQuery({ ...getListFolderChildrenQueryOptions(id, { limit: 200 }), enabled: isExpanded });
  const subfolders = (children.data?.items ?? []).filter((i) => i.kind === 'folder');
  return (
    <TreeItem
      id={id}
      title={name}
      hasChildItems={children.data ? subfolders.length > 0 : true}
      isLoading={isExpanded && children.isPending}
      loadingLabel={t('browse.loadingSubfolders')}
      toggleLabel={t('browse.expandCollapse')}
    >
      {subfolders.map((f) => (
        <ScopeNode key={f.id} id={f.id} name={f.name} expanded={expanded} />
      ))}
    </TreeItem>
  );
}

/** "Search in…": picks the folder whose subtree the search is limited to (keyboard tree, single selection). */
export function ScopeDialog({ onClose, onPick }: { onClose: () => void; onPick: (folderId: string) => void }) {
  const { t } = useTranslation();
  const root = useGetRootFolder({ query: { staleTime: 5 * 60_000 } });
  const [expandedState, setExpanded] = useState<Set<Key> | null>(null);
  const expanded = expandedState ?? new Set<Key>(root.data ? [root.data.id] : []);
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <Dialog
      title={t('search.scope.dialogTitle')}
      isOpen
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close}>{t('items.cancel')}</Button>
          <Button
            variant="primary"
            isDisabled={!selected}
            onPress={() => {
              if (selected) onPick(selected);
              close();
            }}
          >
            {t('search.scope.choose')}
          </Button>
        </>
      )}
    >
      {root.data ? (
        <Tree
          aria-label={t('search.scope.tree')}
          selectionMode="single"
          selectedKeys={selected ? [selected] : []}
          onSelectionChange={(keys: Selection) => {
            const k = keys === 'all' ? null : [...keys][0];
            setSelected(k ? String(k) : null);
          }}
          expandedKeys={expanded}
          onExpandedChange={(keys) => setExpanded(new Set(keys))}
          className="max-h-80 overflow-auto border border-subtle rounded-card p-1"
        >
          <ScopeNode id={root.data.id} name={root.data.name} expanded={expanded} />
        </Tree>
      ) : (
        <Spinner label={t('app.loading')} />
      )}
    </Dialog>
  );
}
