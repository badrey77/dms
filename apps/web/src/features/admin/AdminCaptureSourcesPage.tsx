import {
  ApiError,
  getListCaptureSourcesQueryKey,
  useCreateCaptureSource,
  useDeleteCaptureSource,
  useGetFolder,
  useListCaptureSources,
  usePollCaptureSource,
  useUpdateCaptureSource,
  type CaptureSource,
  type CaptureSourceConfig,
  type CaptureSourceKind,
} from '@dms/api-client';
import { AlertDialog, Banner, Button, Checkbox, DataTable, Dialog, EmptyState, Icon, Option, Select, Spinner, StatusPill, TextField, useToast, type DataTableColumn } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { FolderPicker } from '../files/FolderPicker';
import { MaintenanceSection } from './MaintenanceSection';
import { intlLocale } from '../../app/i18n';

const KINDS: CaptureSourceKind[] = ['directory', 's3_prefix', 'imap', 'graph'];
const POLL_MS = 5000;

function FolderName({ id }: { id: string }) {
  const folder = useGetFolder(id, { query: { staleTime: 60_000 } });
  return <bdi>{folder.data ? folder.data.path || folder.data.name : '…'}</bdi>;
}

const kindOf = (c: CaptureSourceConfig) => c.kind;

/** Field-level messages of a 400 `VALIDATION_FAILED` (`errors[{path, message}]`). */
function fieldErrors(e: unknown): Record<string, string> {
  if (!(e instanceof ApiError)) return {};
  const list = (e.problem.errors as Array<{ path?: string; message?: string }> | undefined) ?? [];
  return Object.fromEntries(list.filter((x) => x.path).map((x) => [x.path!, x.message ?? '']));
}

interface FormState {
  name: string;
  kind: CaptureSourceKind;
  target: { id: string; name: string } | null;
  pollSeconds: string;
  enabled: boolean;
  path: string;
  prefix: string;
  separatorBarcode: string;
  host: string;
  port: string;
  secure: boolean;
  username: string;
  mailbox: string;
  folder: string;
  azureTenantId: string;
  clientId: string;
  secret: string;
  removeSecret: boolean;
}

function initial(s: CaptureSource | null, rootId: string | null): FormState {
  const c = s?.config as Record<string, unknown> | undefined;
  const str = (k: string, d = '') => (typeof c?.[k] === 'string' ? (c[k] as string) : d);
  return {
    name: s?.name ?? '',
    kind: s?.kind ?? 'directory',
    target: s ? { id: s.targetFolderId, name: '' } : rootId ? { id: rootId, name: '' } : null,
    pollSeconds: String(s?.pollSeconds ?? 10),
    enabled: s?.enabled ?? true,
    path: str('path'),
    prefix: str('prefix'),
    separatorBarcode: str('separatorBarcode'),
    host: str('host'),
    port: String(c?.port ?? 993),
    secure: typeof c?.secure === 'boolean' ? c.secure : true,
    username: str('username'),
    mailbox: str('mailbox', s?.kind === 'imap' ? 'INBOX' : ''),
    folder: str('folder', 'inbox'),
    azureTenantId: str('azureTenantId'),
    clientId: str('clientId'),
    secret: '',
    removeSecret: false,
  };
}

function toConfig(f: FormState): CaptureSourceConfig {
  const sep = f.separatorBarcode.trim();
  switch (f.kind) {
    case 'directory':
      return { kind: 'directory', path: f.path.trim(), ...(sep ? { separatorBarcode: sep } : {}) };
    case 's3_prefix':
      return { kind: 's3_prefix', prefix: f.prefix.trim(), ...(sep ? { separatorBarcode: sep } : {}) };
    case 'imap':
      return { kind: 'imap', host: f.host.trim(), port: Number(f.port) || 993, secure: f.secure, username: f.username.trim(), mailbox: f.mailbox.trim() || 'INBOX' };
    default:
      return { kind: 'graph', azureTenantId: f.azureTenantId.trim(), clientId: f.clientId.trim(), mailbox: f.mailbox.trim(), folder: f.folder.trim() || 'inbox' };
  }
}

/** Create / edit form; the fields follow the kind. The secret is write-only: it is never shown, an empty field keeps the stored one. */
function SourceDialog({ source, onClose }: { source: CaptureSource | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [f, setF] = useState<FormState>(() => initial(source, null));
  const [choosing, setChoosing] = useState(false);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((s) => ({ ...s, [k]: v }));
  const done = async (message: string) => {
    await qc.invalidateQueries({ queryKey: getListCaptureSourcesQueryKey() });
    toast({ tone: 'success', title: message });
    onClose();
  };
  const create = useCreateCaptureSource({ mutation: { onSuccess: (s) => done(t('capture.created', { name: s.name })) } });
  const update = useUpdateCaptureSource({ mutation: { onSuccess: (s) => done(t('capture.saved', { name: s.name })) } });
  const mutation = source ? update : create;
  const errors = fieldErrors(mutation.error);
  const secretLabel = f.kind === 'graph' ? t('capture.fields.secretGraph') : t('capture.fields.secret');
  const mail = f.kind === 'imap' || f.kind === 'graph';

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!f.target) return;
    const base = { name: f.name.trim(), config: toConfig(f), targetFolderId: f.target.id, enabled: f.enabled, pollSeconds: Number(f.pollSeconds) || 10 };
    if (source) update.mutate({ id: source.id, data: { ...base, ...(f.removeSecret ? { secret: null } : f.secret ? { secret: f.secret } : {}) } });
    else create.mutate({ data: { ...base, ...(f.secret ? { secret: f.secret } : {}) } });
  };
  const err = (path: string) => (errors[path] ? { isInvalid: true, errorMessage: errors[path] } : {});

  return (
    <Dialog title={source ? t('capture.editTitle', { name: source.name }) : t('capture.createTitle')} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
        <TextField label={t('capture.fields.name')} value={f.name} onChange={(v) => set('name', v)} isRequired {...err('name')} />
        <Select
          label={t('capture.fields.kind')}
          selectedKey={f.kind}
          onSelectionChange={(k) => set('kind', String(k) as CaptureSourceKind)}
          isDisabled={!!source}
          items={KINDS.map((id) => ({ id, label: t(`capture.kinds.${id}`) }))}
        >
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>

        {f.kind === 'directory' && <TextField label={t('capture.fields.path')} value={f.path} onChange={(v) => set('path', v)} isRequired {...err('config.path')} />}
        {f.kind === 's3_prefix' && <TextField label={t('capture.fields.prefix')} value={f.prefix} onChange={(v) => set('prefix', v)} isRequired {...err('config.prefix')} />}
        {(f.kind === 'directory' || f.kind === 's3_prefix') && (
          <TextField label={t('capture.fields.separatorBarcode')} description={t('capture.fields.separatorHint')} value={f.separatorBarcode} onChange={(v) => set('separatorBarcode', v)} />
        )}
        {f.kind === 'imap' && (
          <>
            <TextField label={t('capture.fields.host')} value={f.host} onChange={(v) => set('host', v)} isRequired {...err('config.host')} />
            <div className="grid grid-cols-2 gap-3">
              <TextField label={t('capture.fields.port')} value={f.port} onChange={(v) => set('port', v)} inputMode="numeric" {...err('config.port')} />
              <TextField label={t('capture.fields.mailbox')} value={f.mailbox} onChange={(v) => set('mailbox', v)} />
            </div>
            <TextField label={t('capture.fields.username')} value={f.username} onChange={(v) => set('username', v)} isRequired autoComplete="off" {...err('config.username')} />
            <Checkbox isSelected={f.secure} onChange={(v) => set('secure', v)}>
              {t('capture.fields.secure')}
            </Checkbox>
          </>
        )}
        {f.kind === 'graph' && (
          <>
            <TextField label={t('capture.fields.azureTenantId')} value={f.azureTenantId} onChange={(v) => set('azureTenantId', v)} isRequired {...err('config.azureTenantId')} />
            <TextField label={t('capture.fields.clientId')} value={f.clientId} onChange={(v) => set('clientId', v)} isRequired {...err('config.clientId')} />
            <div className="grid grid-cols-2 gap-3">
              <TextField label={t('capture.fields.mailbox')} value={f.mailbox} onChange={(v) => set('mailbox', v)} isRequired {...err('config.mailbox')} />
              <TextField label={t('capture.fields.folder')} value={f.folder} onChange={(v) => set('folder', v)} />
            </div>
          </>
        )}
        {mail && (
          <>
            <TextField
              label={secretLabel}
              type="password"
              autoComplete="new-password"
              value={f.secret}
              onChange={(v) => set('secret', v)}
              description={source?.hasSecret ? t('capture.fields.secretKeep') : t('capture.fields.secretRequired')}
              isDisabled={f.removeSecret}
              {...err('secret')}
            />
            {source?.hasSecret && (
              <Checkbox isSelected={f.removeSecret} onChange={(v) => set('removeSecret', v)}>
                {t('capture.fields.removeSecret')}
              </Checkbox>
            )}
          </>
        )}

        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink">{t('capture.fields.targetFolder')}</span>
          <div className="flex items-center gap-2 flex-wrap">
            <strong className="text-ink">{f.target ? <TargetName id={f.target.id} name={f.target.name} /> : '—'}</strong>
            <Button aria-expanded={choosing} onPress={() => setChoosing((v) => !v)}>
              {t('capture.fields.chooseFolder')}
            </Button>
          </div>
          {errors.targetFolderId && <span className="text-xs text-danger">{errors.targetFolderId}</span>}
          {choosing && (
            <div className="border border-subtle rounded-card p-1 max-h-60 overflow-auto">
              <FolderPicker label={t('capture.fields.folderTree')} selected={f.target?.id ?? null} onSelect={(x) => set('target', x)} />
            </div>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3 items-end">
          <TextField label={t('capture.fields.pollSeconds')} value={f.pollSeconds} onChange={(v) => set('pollSeconds', v)} inputMode="numeric" {...err('pollSeconds')} />
          <Checkbox isSelected={f.enabled} onChange={(v) => set('enabled', v)}>
            {t('capture.fields.enabled')}
          </Checkbox>
        </div>

        {mutation.error && Object.keys(errors).length === 0 && (
          <Banner tone="danger" role="alert">
            {problemMessage(mutation.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={mutation.isPending} isDisabled={!f.target || !f.name.trim()}>
            {t('admin.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function TargetName({ id, name }: { id: string; name: string }) {
  return name ? <bdi>{name}</bdi> : <FolderName id={id} />;
}

/**
 * Admin → Capture sources (T10.41, `admin.pipeline`): the folders, S3 prefixes and mailboxes the server watches, with their last poll
 * and counts; create, edit, delete (the secret is write-only) and "Poll now". Maintenance (GC, scrub) sits below.
 */
export function AdminCaptureSourcesPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.pipeline');
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useListCaptureSources({ query: { enabled: allowed || access.isLoading, refetchInterval: POLL_MS } });
  const [editing, setEditing] = useState<CaptureSource | 'new' | null>(null);
  const [deleting, setDeleting] = useState<CaptureSource | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: getListCaptureSourcesQueryKey() });
  const poll = usePollCaptureSource({
    mutation: {
      onSuccess: (_d, { id }) => toast({ tone: 'success', title: t('capture.polled', { name: list.data?.items.find((s) => s.id === id)?.name ?? '' }) }),
      onError: (e, { id }) => toast({ tone: 'danger', title: t('capture.pollFailed', { name: list.data?.items.find((s) => s.id === id)?.name ?? '' }), description: problemMessage(e, t) }),
      onSettled: () => void refresh(),
    },
  });
  const remove = useDeleteCaptureSource({
    mutation: {
      onSuccess: () => toast({ tone: 'success', title: t('capture.deleted', { name: deleting?.name ?? '' }) }),
      onError: () => toast({ tone: 'danger', title: t('capture.deleteFailed', { name: deleting?.name ?? '' }) }),
      onSettled: () => {
        setDeleting(null);
        void refresh();
      },
    },
  });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'medium' }), [i18n.language]);

  const columns = useMemo<DataTableColumn<CaptureSource>[]>(
    () => [
      { id: 'name', header: t('capture.columns.name'), isRowHeader: true, sortValue: (s) => s.name, cell: (s) => <bdi className="font-medium">{s.name}</bdi> },
      { id: 'kind', header: t('capture.columns.kind'), sortValue: (s) => s.kind, cell: (s) => t(`capture.kinds.${kindOf(s.config)}`) },
      { id: 'target', header: t('capture.columns.target'), cell: (s) => <FolderName id={s.targetFolderId} /> },
      {
        id: 'enabled',
        header: t('capture.columns.enabled'),
        sortValue: (s) => (s.enabled ? 1 : 0),
        cell: (s) => <StatusPill tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? t('capture.enabled') : t('capture.disabled')}</StatusPill>,
      },
      {
        id: 'lastPoll',
        header: t('capture.columns.lastPoll'),
        sortValue: (s) => s.lastPollAt ?? '',
        cell: (s) =>
          !s.lastPollAt ? (
            <span className="text-muted">{t('capture.never')}</span>
          ) : s.lastStatus === 'error' ? (
            <StatusPill tone="danger" icon="alert" className="normal-case">
              {t('capture.pollError', { when: date.format(new Date(s.lastPollAt)), error: s.lastError ?? '' })}
            </StatusPill>
          ) : (
            <StatusPill tone="success" className="normal-case">
              {t('capture.pollOk', { when: date.format(new Date(s.lastPollAt)) })}
            </StatusPill>
          ),
      },
      { id: 'counts', header: t('capture.columns.counts'), cell: (s) => <span className="text-sm">{t('capture.countsText', { ...s.counts })}</span> },
      {
        id: 'actions',
        header: t('capture.columns.actions'),
        hideHeader: true,
        hideable: false,
        cell: (s) => (
          <span className="flex gap-2">
            <Button onPress={() => poll.mutate({ id: s.id })} isPending={poll.isPending && poll.variables?.id === s.id} aria-label={t('capture.pollNowItem', { name: s.name })}>
              <Icon name="restore" />
              {t('capture.pollNow')}
            </Button>
            <Button onPress={() => setEditing(s)} aria-label={t('capture.editItem', { name: s.name })}>
              <Icon name="pencil" />
              {t('capture.edit')}
            </Button>
            <Button variant="danger" onPress={() => setDeleting(s)} aria-label={t('capture.deleteItem', { name: s.name })}>
              <Icon name="trash" />
              {t('capture.delete')}
            </Button>
          </span>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, date, poll.isPending, poll.variables],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  const items = list.data?.items ?? [];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('capture.title')}
        actions={
          <Button variant="primary" onPress={() => setEditing('new')}>
            <Icon name="plus" />
            {t('capture.new')}
          </Button>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('capture.intro')}</p>
      {list.isPending || access.isLoading ? (
        <Spinner label={t('capture.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="inbox" title={t('capture.emptyTitle')} description={t('capture.emptyBody')} />
        </div>
      ) : (
        <DataTable aria-label={t('capture.title')} columns={columns} rows={items} getRowId={(s) => s.id} getRowText={(s) => s.name} defaultSortDescriptor={{ column: 'name', direction: 'ascending' }} />
      )}
      <MaintenanceSection />
      {editing && <SourceDialog source={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {deleting && (
        <AlertDialog
          title={t('capture.deleteTitle', { name: deleting.name })}
          isOpen
          onOpenChange={(o) => !o && setDeleting(null)}
          confirmLabel={t('capture.delete')}
          cancelLabel={t('items.cancel')}
          destructive
          onConfirm={() => remove.mutate({ id: deleting.id })}
        >
          {t('capture.deleteBody')}
        </AlertDialog>
      )}
    </div>
  );
}
