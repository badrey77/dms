import { suggest, suggestQueryKey, type SearchSuggestion } from '@dms/api-client';
import { ComboBox, Icon, Option, type Key } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { useDebounced } from '../permissions/PrincipalSearch';
import { documentHref } from '../viewer/paths';
import { readSearchUrl, searchHref } from './searchUrl';

/** True when a key press happens while typing somewhere (the `/` shortcut must not steal it). */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.getAttribute('role') === 'textbox';
}

/**
 * Global search box in the top bar (T5.42): an ARIA combobox with suggestions from `GET /search/suggest`. `/`
 * focuses it (not while typing in a field, nor with a modifier key); Enter with no suggestion highlighted opens the
 * results page (S10) for the typed text; picking a completion searches it, picking a document opens it.
 */
export function GlobalSearch() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const q = useDebounced(text.trim(), 150);
  const suggestions = useQuery({ queryKey: suggestQueryKey(q), queryFn: ({ signal }) => suggest(q, signal), enabled: q.length > 0, staleTime: 30_000 });
  const items = (suggestions.data?.items ?? []).map((s, i) => ({ id: `${s.kind}:${s.documentId ?? s.text}:${i}`, s }));

  // On the results page the box shows the current query.
  useEffect(() => {
    if (location.pathname === '/search') setText(readSearchUrl(new URLSearchParams(location.search)).q);
  }, [location.pathname, location.search]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || isTyping(e.target)) return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const go = (s: SearchSuggestion) => {
    if (s.kind === 'document' && s.documentId) {
      setText('');
      void navigate(documentHref(s.documentId));
    } else {
      setText(s.text);
      void navigate(searchHref({ q: s.text }));
    }
  };

  return (
    <ComboBox
      label={t('search.globalLabel')}
      hideLabel
      hideButton
      inputRef={input}
      keyShortcuts="/"
      placeholder={t('search.globalPlaceholder')}
      className="w-full max-w-md"
      inputClassName="w-full"
      items={items}
      inputValue={text}
      onInputChange={setText}
      menuTrigger="input"
      selectedKey={null}
      allowsCustomValue
      allowsEmptyCollection
      emptyText={suggestions.isFetching ? t('app.loading') : t('search.noSuggestions')}
      onSelectionChange={(key: Key | null) => {
        const hit = items.find((i) => i.id === key);
        if (hit) go(hit.s);
      }}
      onKeyDown={(e) => {
        const target = e.target as HTMLInputElement;
        if (e.key === 'Enter' && text.trim() && !target.getAttribute('aria-activedescendant')) {
          e.preventDefault();
          void navigate(searchHref({ q: text.trim() }));
          target.blur();
        }
      }}
    >
      {(i) => (
        <Option id={i.id} textValue={i.s.text}>
          <Icon name={i.s.kind === 'document' ? 'document' : 'search'} className="text-muted shrink-0" />
          <span className="flex flex-col min-w-0">
            <span className="truncate">{i.s.text}</span>
            {i.s.detail && <span className="text-xs text-muted truncate">{i.s.detail}</span>}
          </span>
        </Option>
      )}
    </ComboBox>
  );
}
