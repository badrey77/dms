import { isChipTerm, parseQuery, serializeQuery, termToString, type QueryTerm } from '@dms/api-client';
import { Button, Icon, cx } from '@dms/ui';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

type ChipTerm = Extract<QueryTerm, { kind: 'field' | 'range' }>;

function split(q: string): { chips: ChipTerm[]; text: string } {
  const terms = parseQuery(q);
  return { chips: terms.filter(isChipTerm), text: serializeQuery(terms.filter((t) => !isChipTerm(t))) };
}

export interface QueryInputProps {
  /** The committed query (from the URL). */
  value: string;
  onSearch: (q: string) => void;
}

/**
 * QueryInput (S10, T5.40): free text plus `field:value` and range terms as removable chips. Typed field terms
 * become chips when the search runs; Backspace in an empty input removes the last chip. Removing a chip searches
 * again and puts focus back in the input. The search runs on Enter or the Search button (role=search form).
 */
export function QueryInput({ value, onSearch }: QueryInputProps) {
  const { t } = useTranslation();
  const [chips, setChips] = useState<ChipTerm[]>(() => split(value).chips);
  const [text, setText] = useState(() => split(value).text);
  const input = useRef<HTMLInputElement>(null);

  // The URL changed (back / forward, a saved search, the top bar): show that query.
  useEffect(() => {
    const s = split(value);
    setChips(s.chips);
    setText(s.text);
  }, [value]);

  const run = (nextChips: ChipTerm[], nextText: string) => {
    const typed = parseQuery(nextText);
    const all = [...nextChips, ...typed.filter(isChipTerm)];
    const q = serializeQuery([...all, ...typed.filter((x) => !isChipTerm(x))]);
    setChips(all);
    setText(serializeQuery(typed.filter((x) => !isChipTerm(x))));
    onSearch(q);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(chips, text);
  };

  const remove = (index: number) => {
    const next = chips.filter((_, i) => i !== index);
    run(next, text);
    input.current?.focus();
  };

  return (
    <form role="search" aria-label={t('search.formLabel')} onSubmit={submit} className="flex flex-wrap items-stretch gap-2">
      <div
        className={cx(
          'flex flex-1 min-w-64 flex-wrap items-center gap-1 px-1.5 py-1 rounded-control border border-control bg-surface',
          'focus-within:outline-2 focus-within:outline-ink focus-within:outline-offset-1',
        )}
      >
        <Icon name="search" className="text-muted shrink-0 mx-1" />
        {chips.length > 0 && (
          <ul aria-label={t('search.chipsLabel')} className="m-0 p-0 list-none flex flex-wrap gap-1">
            {chips.map((c, i) => {
              const label = termToString(c);
              return (
                <li key={`${label}-${i}`} className="inline-flex items-center gap-0.5 ps-2 rounded-control bg-primary-tint text-ink text-sm font-mono" data-testid="query-chip">
                  <span>{label}</span>
                  <button
                    type="button"
                    onClick={() => remove(i)}
                    aria-label={t('search.removeChip', { term: label })}
                    className="inline-flex items-center justify-center w-6 h-6 rounded-control text-muted hover:bg-hover hover:text-ink cursor-pointer focus-visible:outline-2 focus-visible:outline-ink"
                  >
                    <Icon name="close" size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <input
          ref={input}
          type="search"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && text === '' && chips.length > 0) {
              e.preventDefault();
              remove(chips.length - 1);
            }
          }}
          aria-label={t('search.queryLabel')}
          aria-describedby="query-help"
          placeholder={chips.length ? '' : t('search.queryPlaceholder')}
          className="flex-1 min-w-40 h-8 px-1 bg-transparent text-ink text-sm outline-none placeholder:text-muted"
        />
      </div>
      <Button type="submit" variant="primary">
        {t('search.run')}
      </Button>
      <p id="query-help" className="basis-full m-0 text-xs text-muted">
        {t('search.queryHelp')}
      </p>
    </form>
  );
}
