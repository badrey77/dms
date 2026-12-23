import {
  ApiError,
  getListIdpsQueryKey,
  useCreateIdp,
  useDeleteIdp,
  useListIdps,
  useSetIdpMappers,
  useTestIdp,
  useTestIdpConfig,
  type CreateIdpConfig,
  type IdpMapper,
  type IdpMapperKind,
  type IdpOutput,
  type IdpTestResultOutput,
} from '@dms/api-client';
import { AlertDialog, Banner, Button, Checkbox, DataTable, Dialog, EmptyState, Icon, Link, Option, Select, Spinner, StatusPill, TextAreaField, TextField, useToast, type DataTableColumn } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';

type TestOutcome = { kind: 'ok' | 'failed' | 'unreachable'; message: string };

/** Turns a test answer (`{ok, message}` or a 422 `IDP_UNREACHABLE`) into something readable. */
function outcomeOf(result: IdpTestResultOutput | undefined, error: unknown, t: (k: string) => string): TestOutcome | null {
  if (error) {
    if (error instanceof ApiError && error.code === 'IDP_UNREACHABLE') return { kind: 'unreachable', message: error.problem.detail ?? t('idps.unreachable') };
    return { kind: 'failed', message: problemMessage(error, t as never) };
  }
  if (!result) return null;
  return { kind: result.ok ? 'ok' : 'failed', message: result.message };
}

function TestBanner({ outcome }: { outcome: TestOutcome }) {
  const { t } = useTranslation();
  return (
    <Banner
      tone={outcome.kind === 'ok' ? 'success' : 'danger'}
      title={outcome.kind === 'ok' ? t('idps.testOk') : outcome.kind === 'unreachable' ? t('idps.unreachableTitle') : t('idps.testFailed')}
      role={outcome.kind === 'ok' ? 'status' : 'alert'}
    >
      {outcome.message}
    </Banner>
  );
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** Add an OIDC or SAML identity provider: test the connection before saving (`POST /tenant/idps/test`). */
function AddIdpDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [kind, setKind] = useState<'oidc' | 'saml'>('oidc');
  const [displayName, setDisplayName] = useState('');
  const [alias, setAlias] = useState('');
  const [aliasTouched, setAliasTouched] = useState(false);
  const [issuer, setIssuer] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [scopes, setScopes] = useState('');
  const [ssoUrl, setSsoUrl] = useState('');
  const [entityId, setEntityId] = useState('');
  const [certificate, setCertificate] = useState('');
  const [managesUsers, setManagesUsers] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const test = useTestIdpConfig();
  const create = useCreateIdp({
    mutation: {
      onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: getListIdpsQueryKey() });
        toast({ tone: 'success', title: t('idps.added', { name: displayName.trim() }) });
        onClose();
      },
      onError: (e) => {
        if (e instanceof ApiError && e.status === 409) setErrors({ alias: t('idps.aliasExists') });
      },
    },
  });

  const config = (): CreateIdpConfig =>
    kind === 'oidc'
      ? { kind: 'oidc', issuer: issuer.trim(), clientId: clientId.trim(), clientSecret, ...(scopes.trim() ? { scopes: scopes.trim() } : {}) }
      : { kind: 'saml', singleSignOnUrl: ssoUrl.trim(), ...(entityId.trim() ? { entityId: entityId.trim() } : {}), ...(certificate.trim() ? { signingCertificate: certificate.trim() } : {}) };

  const validate = (forTest: boolean) => {
    const next: Record<string, string> = {};
    const url = (v: string) => /^https?:\/\/\S+$/.test(v.trim());
    if (kind === 'oidc') {
      if (!url(issuer)) next.issuer = t('idps.urlInvalid');
      if (!forTest) {
        if (!clientId.trim()) next.clientId = t('idps.required');
        if (!clientSecret) next.clientSecret = t('idps.required');
      }
    } else if (!url(ssoUrl)) next.ssoUrl = t('idps.urlInvalid');
    if (!forTest) {
      if (!displayName.trim()) next.displayName = t('idps.required');
      if (!/^[a-z][a-z0-9-]{1,40}$/.test(alias)) next.alias = t('idps.aliasInvalid');
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (validate(false)) create.mutate({ data: { alias, displayName: displayName.trim(), managesUsers, config: config() } });
  };
  const outcome = outcomeOf(test.data, test.error, t as never);
  const clear = (key: string) => setErrors((x) => ({ ...x, [key]: '' }));
  const err = (k: string) => (errors[k] ? { isInvalid: true, errorMessage: errors[k] } : {});

  return (
    <Dialog title={t('idps.addTitle')} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <Select label={t('idps.kind')} selectedKey={kind} onSelectionChange={(k) => k && (setKind(k as 'oidc' | 'saml'), test.reset())}>
          <Option id="oidc" textValue="OpenID Connect">
            OpenID Connect
          </Option>
          <Option id="saml" textValue="SAML 2.0">
            SAML 2.0
          </Option>
        </Select>
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label={t('idps.displayName')}
            value={displayName}
            onChange={(v) => {
              setDisplayName(v);
              clear('displayName');
              if (!aliasTouched) setAlias(slugify(v));
            }}
            isRequired
            {...err('displayName')}
          />
          <TextField
            label={t('idps.alias')}
            description={t('idps.aliasHint')}
            value={alias}
            onChange={(v) => {
              setAlias(v);
              setAliasTouched(true);
              clear('alias');
            }}
            isRequired
            {...err('alias')}
          />
        </div>
        {kind === 'oidc' ? (
          <>
            <TextField label={t('idps.issuer')} description={t('idps.issuerHint')} value={issuer} onChange={(v) => (setIssuer(v), clear('issuer'), test.reset())} isRequired {...err('issuer')} />
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField label={t('idps.clientId')} value={clientId} onChange={(v) => (setClientId(v), clear('clientId'))} isRequired {...err('clientId')} />
              <TextField label={t('idps.clientSecret')} type="password" autoComplete="off" value={clientSecret} onChange={(v) => (setClientSecret(v), clear('clientSecret'))} isRequired {...err('clientSecret')} />
            </div>
            <TextField label={t('idps.scopes')} description={t('idps.scopesHint')} value={scopes} onChange={setScopes} />
          </>
        ) : (
          <>
            <TextField label={t('idps.ssoUrl')} value={ssoUrl} onChange={(v) => (setSsoUrl(v), clear('ssoUrl'), test.reset())} isRequired {...err('ssoUrl')} />
            <TextField label={t('idps.entityId')} value={entityId} onChange={setEntityId} />
            <TextAreaField label={t('idps.certificate')} description={t('idps.certificateHint')} value={certificate} onChange={setCertificate} rows={4} />
          </>
        )}
        <Checkbox isSelected={managesUsers} onChange={setManagesUsers}>
          {t('idps.managesUsers')}
        </Checkbox>
        <p className="m-0 -mt-2 text-xs text-muted">{t('idps.managesUsersHint')}</p>
        {outcome && <TestBanner outcome={outcome} />}
        {create.error && !(create.error instanceof ApiError && create.error.status === 409) && (
          <Banner tone="danger" role="alert">
            {problemMessage(create.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button isPending={test.isPending} onPress={() => validate(true) && test.mutate({ data: { config: config() as never } })}>
            {t('idps.test')}
          </Button>
          <Button type="submit" variant="primary" isPending={create.isPending}>
            {t('idps.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

const emptyMapper = (): IdpMapper => ({ name: '', kind: 'group', claim: 'groups', group: '' });

/** Claim and group mappers of one provider (`PUT /tenant/idps/{alias}/mappers` replaces the whole set). */
function MappersDialog({ idp, onClose }: { idp: IdpOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [rows, setRows] = useState<IdpMapper[]>(() => idp.mappers.map((m) => ({ ...m })));
  const [error, setError] = useState<string | null>(null);
  const save = useSetIdpMappers({
    mutation: {
      onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: getListIdpsQueryKey() });
        toast({ tone: 'success', title: t('idps.mappersSaved', { name: idp.displayName }) });
        onClose();
      },
    },
  });
  const set = (i: number, patch: Partial<IdpMapper>) => setRows((r) => r.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const bad = rows.some((m) => !/^[a-zA-Z0-9 _.-]{1,60}$/.test(m.name) || !m.claim.trim() || (m.kind === 'attribute' ? !m.userAttribute?.trim() : !m.group?.trim()));
    if (bad) return setError(t('idps.mapperInvalid'));
    setError(null);
    save.mutate({
      alias: idp.alias,
      data: {
        mappers: rows.map((m) => (m.kind === 'attribute' ? { name: m.name, kind: m.kind, claim: m.claim.trim(), userAttribute: m.userAttribute?.trim() } : { name: m.name, kind: m.kind, claim: m.claim.trim(), group: m.group?.trim(), ...(m.value?.trim() ? { value: m.value.trim() } : {}) })),
      },
    });
  };
  return (
    <Dialog title={t('idps.mappersTitle', { name: idp.displayName })} isOpen onOpenChange={(o) => !o && onClose()} size="xl">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <p className="m-0 text-sm">{t('idps.mappersIntro')}</p>
        {rows.length === 0 && <p className="m-0 text-sm text-muted">{t('idps.mappersNone')}</p>}
        <ul className="m-0 p-0 list-none flex flex-col gap-3">
          {rows.map((m, i) => (
            <li key={i} className="grid gap-3 sm:grid-cols-[1fr_9rem_1fr_1fr_auto] items-end border border-subtle rounded-card p-3">
              <TextField label={t('idps.mapperName')} value={m.name} onChange={(v) => set(i, { name: v })} />
              <Select label={t('idps.mapperKind')} selectedKey={m.kind} onSelectionChange={(k) => k && set(i, { kind: k as IdpMapperKind })}>
                <Option id="group" textValue={t('idps.mapperKinds.group')}>
                  {t('idps.mapperKinds.group')}
                </Option>
                <Option id="attribute" textValue={t('idps.mapperKinds.attribute')}>
                  {t('idps.mapperKinds.attribute')}
                </Option>
              </Select>
              <TextField label={t('idps.mapperClaim')} value={m.claim} onChange={(v) => set(i, { claim: v })} />
              {m.kind === 'attribute' ? (
                <TextField label={t('idps.mapperUserAttribute')} value={m.userAttribute ?? ''} onChange={(v) => set(i, { userAttribute: v })} />
              ) : (
                <TextField label={t('idps.mapperGroup')} value={m.group ?? ''} onChange={(v) => set(i, { group: v })} />
              )}
              <Button onPress={() => setRows((r) => r.filter((_, j) => j !== i))} aria-label={t('idps.removeMapper', { name: m.name || String(i + 1) })}>
                <Icon name="trash" />
              </Button>
            </li>
          ))}
        </ul>
        <div>
          <Button onPress={() => setRows((r) => [...r, emptyMapper()])}>
            <Icon name="plus" />
            {t('idps.addMapper')}
          </Button>
        </div>
        {(error || save.error) && (
          <Banner tone="danger" role="alert">
            {error ?? problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {t('idps.saveMappers')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Admin → Identity providers (T7.41): the tenant's own upstream providers (OIDC / SAML), connection test, mappers, removal. */
export function AdminIdpPage() {
  const { t } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.tenant');
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useListIdps({ query: { enabled: allowed || access.isLoading } });
  const [adding, setAdding] = useState(false);
  const [mapping, setMapping] = useState<IdpOutput | null>(null);
  const [deleting, setDeleting] = useState<IdpOutput | null>(null);
  const [tested, setTested] = useState<{ alias: string; outcome: TestOutcome } | null>(null);
  const testSaved = useTestIdp();
  const remove = useDeleteIdp({
    mutation: {
      onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: getListIdpsQueryKey() });
        toast({ tone: 'success', title: t('idps.deleted') });
      },
      onError: (e) => toast({ tone: 'danger', title: t('idps.deleteFailed'), description: problemMessage(e, t) }),
    },
  });
  const runTest = (idp: IdpOutput) =>
    testSaved.mutate(
      { alias: idp.alias },
      {
        onSuccess: (r) => setTested({ alias: idp.alias, outcome: outcomeOf(r, null, t as never)! }),
        onError: (e) => setTested({ alias: idp.alias, outcome: outcomeOf(undefined, e, t as never)! }),
      },
    );

  const columns = useMemo<DataTableColumn<IdpOutput>[]>(
    () => [
      {
        id: 'name',
        header: t('idps.columnName'),
        isRowHeader: true,
        sortValue: (r) => r.displayName,
        cell: (r) => (
          <span className="flex flex-col items-start">
            <span className="font-medium text-ink">{r.displayName}</span>
            <span dir="ltr" className="text-xs text-muted font-mono">{r.alias}</span>
          </span>
        ),
      },
      { id: 'kind', header: t('idps.columnKind'), cell: (r) => <StatusPill tone="primary">{r.kind === 'oidc' ? 'OIDC' : 'SAML'}</StatusPill> },
      {
        id: 'status',
        header: t('idps.columnStatus'),
        cell: (r) => (
          <StatusPill tone={r.enabled && r.syncStatus !== 'error' ? 'success' : 'warning'}>
            {r.enabled ? (r.syncStatus === 'error' ? t('idps.syncError') : t('idps.enabled')) : t('idps.disabled')}
          </StatusPill>
        ),
      },
      { id: 'users', header: t('idps.columnUsers'), cell: (r) => (r.managesUsers ? t('idps.managesUsersShort') : t('idps.localToo')) },
      { id: 'mappers', header: t('idps.columnMappers'), align: 'end', cell: (r) => r.mappers.length },
      {
        id: 'actions',
        header: t('idps.columnActions'),
        hideHeader: true,
        cell: (r) => (
          <span className="flex gap-2">
            <Button onPress={() => runTest(r)} aria-label={t('idps.testFor', { name: r.displayName })} isPending={testSaved.isPending && testSaved.variables?.alias === r.alias}>
              {t('idps.test')}
            </Button>
            <Button onPress={() => setMapping(r)} aria-label={t('idps.mappersFor', { name: r.displayName })}>
              {t('idps.mappers')}
            </Button>
            <Button variant="danger" onPress={() => setDeleting(r)} aria-label={t('idps.deleteFor', { name: r.displayName })}>
              {t('idps.delete')}
            </Button>
          </span>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, testSaved.isPending, testSaved.variables],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title={t('idps.title')}
        actions={
          allowed && (
            <Button variant="primary" onPress={() => setAdding(true)}>
              <Icon name="plus" />
              {t('idps.add')}
            </Button>
          )
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">
        {t('idps.intro')} <Link href="/admin/users">{t('idps.inviteLink')}</Link>
      </p>
      {tested && (
        <div role="region" aria-label={t('idps.testResult')}>
          <TestBanner outcome={tested.outcome} />
        </div>
      )}
      {list.isPending || access.isLoading ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="shield" title={t('idps.empty')} description={t('idps.emptyBody')} />
        </div>
      ) : (
        <DataTable aria-label={t('idps.title')} columns={columns} rows={list.data.items} getRowId={(r) => r.alias} getRowText={(r) => r.displayName} defaultSortDescriptor={{ column: 'name', direction: 'ascending' }} />
      )}
      {adding && <AddIdpDialog onClose={() => setAdding(false)} />}
      {mapping && <MappersDialog idp={mapping} onClose={() => setMapping(null)} />}
      {deleting && (
        <AlertDialog
          title={t('idps.deleteTitle', { name: deleting.displayName })}
          isOpen
          onOpenChange={(o) => !o && setDeleting(null)}
          confirmLabel={t('idps.delete')}
          cancelLabel={t('items.cancel')}
          destructive
          onConfirm={() => remove.mutate({ alias: deleting.alias })}
        >
          {t('idps.deleteBody')}
        </AlertDialog>
      )}
    </div>
  );
}
