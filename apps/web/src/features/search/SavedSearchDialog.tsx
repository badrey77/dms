import {
  ApiError,
  createSavedSearch,
  isSharePrincipal,
  savedSearchesQueryKey,
  updateSavedSearch,
  type Principal,
  type SavedSearchItem,
  type SavedSearchState,
  type SavedSearchShareInput,
} from '@dms/api-client';
import { Banner, Button, Dialog, Icon, IconButton, TextField, useToast } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { PrincipalSearch } from '../permissions/PrincipalSearch';
import { principalKey } from '../permissions/rights';

type Share = SavedSearchShareInput & { displayName: string };

export type SavedSearchDialogProps =
  | { mode: 'create'; query: SavedSearchState; onClose: () => void; onSaved?: (s: SavedSearchItem) => void }
  | { mode: 'rename' | 'share'; saved: SavedSearchItem; onClose: () => void; onSaved?: (s: SavedSearchItem) => void };

/** Users and groups the search is shared with, with a principal picker (T5.43; same picker as the Permissions dialog). */
function SharePicker({ shares, onChange }: { shares: Share[]; onChange: (s: Share[]) => void }) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<Principal | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const exclude = new Set(shares.map((s) => principalKey(s)));
  const add = () => {
    if (!picked || !isSharePrincipal(picked) || !picked.id) return;
    onChange([...shares, { type: picked.type, id: picked.id, displayName: picked.displayName }]);
    setPicked(null);
    setResetKey((k) => k + 1);
  };
  return (
    <fieldset className="m-0 p-3 border border-subtle rounded-card flex flex-col gap-2">
      <legend className="px-1 text-sm font-semibold text-ink">{t('savedSearches.shareLegend')}</legend>
      <p className="m-0 text-xs text-muted">{t('savedSearches.shareHint')}</p>
      {shares.length > 0 && (
        <ul aria-label={t('savedSearches.sharedWithList')} className="m-0 p-0 list-none flex flex-wrap gap-1">
          {shares.map((s) => (
            <li key={principalKey(s)} className="inline-flex items-center gap-1 ps-2 rounded-control bg-primary-tint text-sm text-ink">
              <Icon name={s.type === 'group' ? 'users' : 'user'} size={14} />
              {s.type === 'group' ? t('permissions.principal.group', { name: s.displayName }) : s.displayName}
              <IconButton aria-label={t('savedSearches.unshare', { name: s.displayName })} onPress={() => onChange(shares.filter((x) => x !== s))}>
                <Icon name="close" size={12} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <PrincipalSearch
          key={resetKey}
          label={t('savedSearches.shareWith')}
          placeholder={t('savedSearches.sharePlaceholder')}
          className="flex-1 min-w-56"
          exclude={exclude}
          filter={isSharePrincipal}
          value={picked}
          onChange={setPicked}
        />
        <Button onPress={add} isDisabled={!picked}>
          <Icon name="plus" />
          {t('savedSearches.addShare')}
        </Button>
      </div>
    </fieldset>
  );
}

/** Save search (create), Rename, Share: the S10 / S11 dialogs of a saved search. */
export function SavedSearchDialog(props: SavedSearchDialogProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const existing = props.mode === 'create' ? null : props.saved;
  const [name, setName] = useState(existing?.name ?? '');
  const [shares, setShares] = useState<Share[]>(existing?.sharedWith ?? []);
  const [nameError, setNameError] = useState<string | null>(null);
  const showName = props.mode !== 'share';
  const showShares = props.mode !== 'rename';

  const save = useMutation({
    mutationFn: () => {
      const sharedWith = shares.map(({ type, id }) => ({ type, id }));
      if (props.mode === 'create') return createSavedSearch({ name: name.trim(), query: props.query, sharedWith });
      return updateSavedSearch(props.saved.id, props.mode === 'rename' ? { name: name.trim() } : { sharedWith });
    },
    onSuccess: async (s) => {
      await qc.invalidateQueries({ queryKey: savedSearchesQueryKey });
      toast({ tone: 'success', title: t(`savedSearches.done.${props.mode}`, { name: s.name }) });
      props.onSaved?.(s);
      props.onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) setNameError(t('savedSearches.nameTaken'));
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (showName && !name.trim()) {
      setNameError(t('savedSearches.nameRequired'));
      return;
    }
    save.mutate();
  };

  const title =
    props.mode === 'create'
      ? t('savedSearches.saveTitle')
      : t(props.mode === 'rename' ? 'savedSearches.renameTitle' : 'savedSearches.shareTitle', { name: props.saved.name });

  return (
    <Dialog title={title} isOpen onOpenChange={(o) => !o && props.onClose()} size="lg">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        {showName && (
          <TextField
            label={t('savedSearches.name')}
            value={name}
            onChange={(v) => {
              setName(v);
              setNameError(null);
            }}
            isRequired
            isInvalid={!!nameError}
            errorMessage={nameError ?? undefined}
          />
        )}
        {props.mode === 'create' && (
          <p className="m-0 text-sm text-fg">
            {t('savedSearches.queryIs')} <code dir="ltr" className="font-mono text-ink">{props.query.q || '—'}</code>
          </p>
        )}
        {showShares && <SharePicker shares={shares} onChange={setShares} />}
        {save.error && !nameError && (
          <Banner tone="danger" role="alert">
            {problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={props.onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {props.mode === 'create' ? t('savedSearches.save') : t('admin.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
