import { searchPrincipals, type Principal } from '@dms/api-client';
import { ComboBox, Option, type Key } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { principalKey, principalLabel } from './rights';

export function useDebounced<T>(value: T, ms = 200): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

export interface PrincipalSearchProps {
  label: string;
  placeholder?: string;
  /** Principal keys (`type:id`) not to offer (already chosen). */
  exclude: Set<string>;
  /** Only offer these principals (e.g. users and groups for sharing). */
  filter?: (p: Principal) => boolean;
  /** The picked principal; null when the input no longer matches it. Remount (`key`) to clear the input. */
  value: Principal | null;
  onChange: (p: Principal | null) => void;
  className?: string;
}

/**
 * Principal picker (`GET /principals?q=`): users, groups, roles and Everyone, as an ARIA combobox. Used by the
 * Permissions dialog (T2.40) and the saved-search share picker (T5.43).
 */
export function PrincipalSearch({ label, placeholder, exclude, filter, value, onChange, className }: PrincipalSearchProps) {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const q = useDebounced(input.trim());
  const results = useQuery({ queryKey: ['principals', q], queryFn: ({ signal }) => searchPrincipals(q, signal), enabled: q.length > 0, staleTime: 30_000 });
  const items = (results.data?.items ?? [])
    .filter((p) => !exclude.has(principalKey(p)) && (!filter || filter(p)))
    .map((p) => ({ key: principalKey(p), p }));

  return (
    <ComboBox
      label={label}
      className={className}
      items={items}
      inputValue={input}
      onInputChange={(v) => {
        setInput(v);
        if (value && v !== principalLabel(value, t)) onChange(null);
      }}
      onSelectionChange={(key: Key | null) => {
        const hit = items.find((i) => i.key === key);
        if (hit) {
          onChange(hit.p);
          setInput(principalLabel(hit.p, t));
        }
      }}
      allowsEmptyCollection
      emptyText={q ? (results.isPending ? t('app.loading') : t('permissions.noMatches')) : t('permissions.typeToSearch')}
      placeholder={placeholder ?? t('permissions.addPlaceholder')}
    >
      {(i) => (
        <Option id={i.key} textValue={principalLabel(i.p, t)}>
          <span className="flex flex-col">
            <span>{principalLabel(i.p, t)}</span>
            {i.p.secondary && <span className="text-xs text-muted">{i.p.secondary}</span>}
          </span>
        </Option>
      )}
    </ComboBox>
  );
}
