import {
  RIGHT_PRESETS,
  aclQueryKey,
  getAcl,
  getEffectiveRights,
  normalizeRights,
  presetOf,
  putAcl,
  searchPrincipals,
  type AclEntry,
  type PresetName,
  type Principal,
  type ResourceAcl,
  type ResourceKind,
  type Right,
} from '@dms/api-client';
import {
  AlertDialog,
  Banner,
  Button,
  ComboBox,
  Dialog,
  Icon,
  IconButton,
  Option,
  RightsMatrix,
  Select,
  Spinner,
  StatusPill,
  useToast,
  type Key,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isVersionConflict, problemMessage } from '../../lib/problems';
import { useSession } from '../auth/session';
import { documentQueryKey, invalidateDocument, invalidateFolder } from '../documents/queries';
import { presetLabel, presetOptions, principalKey, principalLabel, rightRows, rightsSummary } from './rights';

export interface PermissionsDialogProps {
  kind: ResourceKind;
  id: string;
  name: string;
  /** Folder whose children list shows the item (refreshed after a save). */
  parentId?: string | null;
  onClose: () => void;
}

interface Draft {
  inherit: boolean;
  entries: AclEntry[];
}

const sameDraft = (a: Draft, b: Draft) =>
  a.inherit === b.inherit &&
  (a.inherit ||
    JSON.stringify(a.entries.map((e) => [principalKey(e.principal), normalizeRights(e.rights)])) ===
      JSON.stringify(b.entries.map((e) => [principalKey(e.principal), normalizeRights(e.rights)])));

const fromAcl = (acl: ResourceAcl): Draft => ({ inherit: acl.inherited, entries: acl.entries.map((e) => ({ ...e, rights: normalizeRights(e.rights) })) });

function useDebounced<T>(value: T, ms = 200): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

/** Principal picker (`GET /principals?q=`): users, groups, roles and Everyone, with a preset and Add. */
function AddPrincipal({ exclude, onAdd }: { exclude: Set<string>; onAdd: (p: Principal, preset: PresetName) => void }) {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [picked, setPicked] = useState<Principal | null>(null);
  const [preset, setPreset] = useState<PresetName>('reader');
  const q = useDebounced(input.trim());
  const results = useQuery({ queryKey: ['principals', q], queryFn: ({ signal }) => searchPrincipals(q, signal), enabled: q.length > 0, staleTime: 30_000 });
  const items = (results.data?.items ?? []).filter((p) => !exclude.has(principalKey(p))).map((p) => ({ key: principalKey(p), p }));

  const add = () => {
    if (!picked) return;
    onAdd(picked, preset);
    setPicked(null);
    setInput('');
  };

  return (
    <fieldset className="flex flex-wrap items-end gap-2 border border-subtle rounded-card p-3 m-0">
      <legend className="px-1 text-sm font-semibold text-ink">{t('permissions.addTitle')}</legend>
      <ComboBox
        label={t('permissions.addLabel')}
        className="flex-1 min-w-56"
        items={items}
        inputValue={input}
        onInputChange={(v) => {
          setInput(v);
          if (picked && v !== principalLabel(picked, t)) setPicked(null);
        }}
        onSelectionChange={(key: Key | null) => {
          const hit = items.find((i) => i.key === key);
          if (hit) {
            setPicked(hit.p);
            setInput(principalLabel(hit.p, t));
          }
        }}
        allowsEmptyCollection
        emptyText={q ? (results.isPending ? t('app.loading') : t('permissions.noMatches')) : t('permissions.typeToSearch')}
        placeholder={t('permissions.addPlaceholder')}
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
      <Select label={t('permissions.preset')} selectedKey={preset} onSelectionChange={(k) => setPreset(k as PresetName)} items={presetOptions(t)}>
        {(o) => <Option id={o.id}>{o.label}</Option>}
      </Select>
      <Button onPress={add} isDisabled={!picked}>
        <Icon name="plus" />
        {t('permissions.add')}
      </Button>
    </fieldset>
  );
}

/** Effective rights of one principal on this item (`GET …/effective-rights`), e.g. to check what bob ends up with. */
function EffectiveRights({ kind, id, entries }: { kind: ResourceKind; id: string; entries: AclEntry[] }) {
  const { t } = useTranslation();
  const { user } = useSession();
  const me: Principal = { type: 'user', id: user.id, displayName: user.displayName, secondary: user.email ?? null, status: 'active' };
  const choices = [me, ...entries.map((e) => e.principal).filter((p) => p.type === 'user' && p.id !== user.id)];
  const [key, setKey] = useState(principalKey(me));
  const who = choices.find((p) => principalKey(p) === key) ?? me;
  const eff = useQuery({
    queryKey: ['effective-rights', kind, id, key],
    queryFn: ({ signal }) => getEffectiveRights(kind, id, who.id === user.id ? undefined : { type: who.type, id: who.id }, signal),
  });
  return (
    <section aria-labelledby="eff-heading" className="flex flex-col gap-2">
      <h3 id="eff-heading" className="m-0 text-sm font-semibold text-ink">
        {t('permissions.effectiveTitle')}
      </h3>
      <div className="flex flex-wrap items-end gap-3">
        <Select label={t('permissions.effectiveFor')} selectedKey={key} onSelectionChange={(k) => setKey(String(k))} items={choices.map((p) => ({ id: principalKey(p), p }))}>
          {(o) => <Option id={o.id}>{o.p.id === user.id ? t('permissions.you', { name: o.p.displayName }) : principalLabel(o.p, t)}</Option>}
        </Select>
        <p className="m-0 text-fg flex-1 min-w-48" aria-live="polite" data-testid="effective-rights">
          {eff.data ? (
            <>
              <StatusPill tone="primary" className="mr-2 normal-case">
                {presetLabel(eff.data.rights, t)}
              </StatusPill>
              {rightsSummary(eff.data.rights, t)}
            </>
          ) : eff.error ? (
            problemMessage(eff.error, t)
          ) : (
            t('app.loading')
          )}
        </p>
      </div>
      <p className="m-0 text-xs text-muted">{t('permissions.effectiveHint')}</p>
    </section>
  );
}

/**
 * Permissions dialog S4 (T2.40, UI plan 1.10): ACL entries as a RightsMatrix with presets, "inherited from
 * <folder>" notice with Break / Restore inheritance, a principal picker and the effective rights of a principal.
 * Saves with `If-Match`; a 412 asks "These permissions changed, reload?".
 */
export function PermissionsDialog({ kind, id, name, parentId, onClose }: PermissionsDialogProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const acl = useQuery({ queryKey: aclQueryKey(kind, id), queryFn: ({ signal }) => getAcl(kind, id, signal), staleTime: 0 });
  const mine = useQuery({ queryKey: ['effective-rights', kind, id, 'me'], queryFn: ({ signal }) => getEffectiveRights(kind, id, undefined, signal) });
  const canManage = (acl.data?.data.rights ?? mine.data?.rights)?.includes('manageAcl') ?? false;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [conflict, setConflict] = useState(false);
  const rows = useMemo(() => rightRows(t), [t]);

  useEffect(() => {
    if (acl.data && !draft) setDraft(fromAcl(acl.data.data));
  }, [acl.data, draft]);

  const save = useMutation({
    mutationFn: (d: Draft) =>
      putAcl(
        kind,
        id,
        d.inherit
          ? { inherit: true }
          : { inherit: false, entries: d.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: normalizeRights(e.rights) })) },
        acl.data?.etag ?? null,
      ),
    onSuccess: async (res) => {
      qc.setQueryData(aclQueryKey(kind, id), res);
      await Promise.all([
        kind === 'document' ? invalidateDocument(qc, id) : invalidateFolder(qc, id),
        parentId ? invalidateFolder(qc, parentId) : undefined,
        qc.invalidateQueries({ queryKey: ['effective-rights', kind, id] }),
      ]);
      toast({ tone: 'success', title: t('permissions.saved', { name }) });
      onClose();
    },
    onError: (e) => {
      if (isVersionConflict(e)) setConflict(true);
    },
  });

  if (conflict) {
    return (
      <AlertDialog
        isOpen
        title={t('permissions.conflictTitle')}
        confirmLabel={t('items.reload')}
        cancelLabel={t('items.cancel')}
        onOpenChange={(open) => !open && onClose()}
        onConfirm={() => {
          setConflict(false);
          setDraft(null);
          save.reset();
          void acl.refetch();
          void qc.invalidateQueries({ queryKey: documentQueryKey(id) });
        }}
      >
        {t('permissions.conflictBody', { name })}
      </AlertDialog>
    );
  }

  const data = acl.data?.data;
  // CORE sends `inheritedFrom` only while inheriting; on an own ACL the restore target is "the parent folder".
  const source = data?.inheritedFrom;
  const canRestore = kind === 'document' || !!parentId;
  const dirty = !!data && !!draft && !sameDraft(draft, fromAcl(data));
  const readOnly = !canManage || !draft || draft.inherit;
  const entries = draft?.inherit && data && !data.inherited ? [] : (draft?.entries ?? []);
  const columns = entries.map((e) => {
    const label = principalLabel(e.principal, t);
    const key = principalKey(e.principal);
    return {
      id: key,
      label,
      isReadOnly: readOnly,
      header: (
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1">
            <Icon name={e.principal.type === 'user' ? 'user' : e.principal.type === 'role' ? 'key' : 'users'} size={14} className="text-muted shrink-0" />
            <span className="truncate">{label}</span>
            {!readOnly && (
              <IconButton
                aria-label={t('permissions.remove', { name: label })}
                onPress={() => setDraft((d) => d && { ...d, entries: d.entries.filter((x) => principalKey(x.principal) !== key) })}
              >
                <Icon name="close" />
              </IconButton>
            )}
          </span>
          {readOnly ? (
            <span className="text-xs font-normal text-muted">{presetLabel(e.rights, t)}</span>
          ) : (
            <Select
              label={t('permissions.presetFor', { name: label })}
              hideLabel
              selectedKey={presetOf(e.rights) ?? 'custom'}
              onSelectionChange={(k) => {
                if (k === 'custom') return;
                const rights = [...RIGHT_PRESETS[k as PresetName]] as Right[];
                setDraft((d) => d && { ...d, entries: d.entries.map((x) => (principalKey(x.principal) === key ? { ...x, rights } : x)) });
              }}
              items={[...presetOptions(t), { id: 'custom', label: t('rights.presets.custom') }]}
              disabledKeys={['custom']}
            >
              {(o) => <Option id={o.id}>{o.label}</Option>}
            </Select>
          )}
        </div>
      ),
    };
  });
  const value = Object.fromEntries(entries.map((e) => [principalKey(e.principal), e.rights]));

  return (
    <Dialog title={t('permissions.title', { name })} isOpen size="xl" onOpenChange={(open) => !open && onClose()}>
      {acl.isPending || mine.isPending || !draft ? (
        acl.error ? (
          <Banner tone="danger">{problemMessage(acl.error, t)}</Banner>
        ) : (
          <Spinner label={t('permissions.loading')} />
        )
      ) : (
        <div className="flex flex-col gap-4">
          {draft.inherit ? (
            <Banner
              tone="info"
              title={source ? t('permissions.inheritedFrom', { name: source.name }) : t('permissions.inherited')}
              actions={
                canManage && data?.inherited ? (
                  <Button onPress={() => setDraft({ inherit: false, entries: draft.entries })}>{t('permissions.break')}</Button>
                ) : undefined
              }
            >
              {data && !data.inherited
                ? t('permissions.restorePending')
                : canManage
                  ? t('permissions.inheritedBody', { name: source?.name ?? '' })
                  : t('permissions.readOnlyBody')}
            </Banner>
          ) : (
            <Banner
              tone={data?.inherited ? 'warning' : 'info'}
              title={data?.inherited ? t('permissions.breakingTitle') : t('permissions.ownTitle')}
              actions={
                canManage && canRestore ? (
                  <Button onPress={() => setDraft({ inherit: true, entries: data?.inherited ? draft.entries : [] })}>{t('permissions.restore')}</Button>
                ) : undefined
              }
            >
              {data?.inherited
                ? t('permissions.breakingBody', { name: source?.name ?? '' })
                : canRestore
                  ? t('permissions.ownBody')
                  : t('permissions.rootBody')}
              {!canManage && ` ${t('permissions.readOnlyBody')}`}
            </Banner>
          )}

          {entries.length > 0 ? (
            <RightsMatrix
              caption={draft.inherit && source ? t('permissions.matrixInherited', { name: source.name }) : t('permissions.matrix')}
              rightHeader={t('permissions.right')}
              rows={rows}
              columns={columns}
              value={value}
              isReadOnly={readOnly}
              grantedLabel={t('permissions.granted')}
              notGrantedLabel={t('permissions.notGranted')}
              cellLabel={(row, col) => t('permissions.cell', { right: row.label, name: col.label })}
              onChange={(colId, rights) =>
                setDraft((d) => d && { ...d, entries: d.entries.map((x) => (principalKey(x.principal) === colId ? { ...x, rights: normalizeRights(rights) } : x)) })
              }
            />
          ) : (
            !draft.inherit && <p className="m-0 text-muted">{t('permissions.noEntries')}</p>
          )}

          {!readOnly && (
            <AddPrincipal
              exclude={new Set(entries.map((e) => principalKey(e.principal)))}
              onAdd={(p, preset) => setDraft((d) => d && { ...d, entries: [...d.entries, { principal: p, rights: [...RIGHT_PRESETS[preset]], preset }] })}
            />
          )}

          <EffectiveRights kind={kind} id={id} entries={entries} />

          {save.error && !isVersionConflict(save.error) && (
            <Banner tone="danger" role="alert">
              {problemMessage(save.error, t)}
            </Banner>
          )}
          <div className="flex justify-end gap-2">
            <Button onPress={onClose}>{canManage ? t('items.cancel') : t('upload.close')}</Button>
            {canManage && (
              <Button variant="primary" onPress={() => save.mutate(draft)} isDisabled={!dirty} isPending={save.isPending}>
                {t('permissions.save')}
              </Button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
