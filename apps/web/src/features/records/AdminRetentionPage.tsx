import {
  assignRetentionSchedule,
  createRetentionSchedule,
  deleteRetentionSchedule,
  etagOf,
  isApiError,
  getListRetentionAssignmentsQueryKey,
  getListRetentionSchedulesQueryKey,
  listRetentionAssignments,
  listRetentionSchedules,
  previewRetentionImpact,
  unassignRetentionSchedule,
  updateRetentionSchedule,
  type RetentionAssignmentOutput,
  type RetentionScheduleOutput,
  type RetentionTargetType,
} from '@dms/api-client';
import {
  Banner,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  EmptyState,
  Icon,
  Option,
  Select,
  Spinner,
  StatusPill,
  TextField,
  useToast,
  type DataTableColumn,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { FolderPicker } from '../files/FolderPicker';
import { useTemplates } from '../metadata/queries';

const TRIGGERS = ['created', 'filed', 'declared', 'event'] as const;
const ACTIONS = ['destroy', 'review', 'transfer'] as const;

/** "7 years", "1 year 6 months", "90 days": the period as the people on the schedule think of it. */
export function PeriodText({ parts }: { parts: { years: number; months: number; days: number } | null; period?: string }) {
  const { t } = useTranslation();
  if (!parts) return null;
  const bits = [
    parts.years ? t('records.period.years', { count: parts.years }) : null,
    parts.months ? t('records.period.months', { count: parts.months }) : null,
    parts.days ? t('records.period.days', { count: parts.days }) : null,
  ].filter(Boolean);
  return <>{bits.join(' ')}</>;
}

export function periodPartsOf(s: { period: string; periodParts?: { years: number; months: number; days: number } | null }) {
  if (s.periodParts) return s.periodParts;
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?$/.exec(s.period);
  return { years: Number(m?.[1] ?? 0), months: Number(m?.[2] ?? 0), days: Number(m?.[3] ?? 0) };
}

const asNumber = (s: string) => (s.trim() === '' ? 0 : Math.max(0, Math.floor(Number(s))));

/** New / Edit schedule: code (permanent), name, trigger, period (years, months, days), action, approval. */
function ScheduleDialog({ schedule, onClose }: { schedule: RetentionScheduleOutput | null; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const initial = schedule ? periodPartsOf(schedule) : { years: 7, months: 0, days: 0 };
  const [code, setCode] = useState(schedule?.code ?? '');
  const [name, setName] = useState(schedule?.name ?? '');
  const [trigger, setTrigger] = useState<(typeof TRIGGERS)[number]>(schedule?.trigger ?? 'created');
  const [years, setYears] = useState(String(initial.years));
  const [months, setMonths] = useState(String(initial.months));
  const [days, setDays] = useState(String(initial.days));
  const [action, setAction] = useState<(typeof ACTIONS)[number]>(schedule?.action ?? 'destroy');
  const [approval, setApproval] = useState(schedule?.approvalRequired ?? true);
  const [errors, setErrors] = useState<{ code?: string; name?: string; period?: string }>({});

  const save = useMutation({
    mutationFn: () => {
      const periodParts = { years: asNumber(years), months: asNumber(months), days: asNumber(days) };
      if (schedule) {
        return updateRetentionSchedule(schedule.id, { name: name.trim(), trigger, action, approvalRequired: approval, periodParts }, { headers: { 'If-Match': etagOf(schedule.rowVersion) } });
      }
      return createRetentionSchedule({ code: code.trim(), name: name.trim(), trigger, action, approvalRequired: approval, periodParts });
    },
    onSuccess: async (s) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention-schedules'] });
      toast({ tone: 'success', title: schedule ? t('records.admin.savedToast', { code: s.code }) : t('records.admin.createdToast', { code: s.code }) });
      onClose();
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    if (!schedule && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(code.trim())) next.code = t('records.admin.codeInvalid');
    if (!name.trim()) next.name = t('records.admin.nameRequired');
    if (asNumber(years) + asNumber(months) + asNumber(days) === 0) next.period = t('records.admin.periodRequired');
    setErrors(next);
    if (Object.keys(next).length === 0) save.mutate();
  };
  const conflict = isApiError(save.error) && save.error.status === 409;

  return (
    <Dialog title={schedule ? t('records.admin.editTitle', { code: schedule.code }) : t('records.admin.newTitle')} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label={t('records.admin.code')}
            description={schedule ? t('records.admin.codePermanent') : t('records.admin.codeHint')}
            value={code}
            onChange={(v) => {
              setCode(v);
              setErrors((x) => ({ ...x, code: undefined }));
            }}
            isDisabled={!!schedule}
            isRequired
            isInvalid={!!errors.code || !!conflict}
            errorMessage={errors.code ?? (conflict ? t('records.admin.codeTaken') : undefined)}
          />
          <TextField
            label={t('records.admin.name')}
            value={name}
            onChange={(v) => {
              setName(v);
              setErrors((x) => ({ ...x, name: undefined }));
            }}
            isRequired
            isInvalid={!!errors.name}
            errorMessage={errors.name}
          />
        </div>
        <Select label={t('records.admin.trigger')} selectedKey={trigger} onSelectionChange={(k) => setTrigger(String(k) as (typeof TRIGGERS)[number])} description={t(`records.trigger.${trigger}Hint`)}>
          {TRIGGERS.map((k) => (
            <Option key={k} id={k} textValue={t(`records.trigger.${k}`)}>
              {t(`records.trigger.${k}`)}
            </Option>
          ))}
        </Select>
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
          <legend className="text-sm font-medium text-ink mb-1">{t('records.admin.period')}</legend>
          <div className="grid gap-3 grid-cols-3">
            <TextField label={t('records.admin.years')} type="number" inputMode="numeric" value={years} onChange={setYears} />
            <TextField label={t('records.admin.months')} type="number" inputMode="numeric" value={months} onChange={setMonths} />
            <TextField label={t('records.admin.days')} type="number" inputMode="numeric" value={days} onChange={setDays} />
          </div>
          {errors.period && (
            <p className="m-0 text-sm text-danger" role="alert">
              {errors.period}
            </p>
          )}
        </fieldset>
        <Select label={t('records.admin.action')} selectedKey={action} onSelectionChange={(k) => setAction(String(k) as (typeof ACTIONS)[number])}>
          {ACTIONS.map((k) => (
            <Option key={k} id={k} textValue={t(`records.action.${k}`)}>
              {t(`records.action.${k}`)}
            </Option>
          ))}
        </Select>
        <Checkbox isSelected={approval} onChange={setApproval}>
          {t('records.admin.approvalRequired')}
        </Checkbox>
        {save.error && !conflict && (
          <Banner tone="danger" role="alert">
            {problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {schedule ? t('records.admin.save') : t('records.admin.create')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export interface AssignTarget {
  type: RetentionTargetType;
  id: string;
  name: string;
}

/** The impact preview of one assignment: "Affects about N documents", what changes, what is kept, and a sample. */
export function ImpactPanel({ scheduleId, target }: { scheduleId: string; target: AssignTarget }) {
  const { t } = useTranslation();
  const impact = useQuery({
    queryKey: ['retention-impact', scheduleId, target.type, target.id],
    queryFn: () => previewRetentionImpact(scheduleId, { targetType: target.type, targetId: target.id }),
    staleTime: 0,
    gcTime: 0,
  });
  if (impact.isPending) return <Spinner label={t('records.impact.loading')} />;
  if (impact.error) return <Banner tone="danger">{problemMessage(impact.error, t)}</Banner>;
  const i = impact.data;
  return (
    <section aria-label={t('records.impact.title')} className="flex flex-col gap-2 border border-subtle rounded-card p-3" data-testid="retention-impact">
      <p className="m-0 text-ink font-semibold" role="status" data-testid="impact-affected">
        {t('records.impact.affects', { count: i.affected })}
      </p>
      <p className="m-0 text-sm text-fg">
        {t('records.impact.breakdown', { changing: i.changing, overridden: i.overridden, unchanged: i.unchanged, inScope: i.inScope })}
      </p>
      {i.sample.length > 0 && (
        <table className="w-full text-sm border-collapse">
          <caption className="text-start text-muted text-xs pb-1">{t('records.impact.sample', { count: i.sample.length })}</caption>
          <thead>
            <tr className="text-start text-muted">
              <th scope="col" className="py-1 pe-3 font-medium text-start">
                {t('records.impact.document')}
              </th>
              <th scope="col" className="py-1 pe-3 font-medium text-start">
                {t('records.impact.folder')}
              </th>
              <th scope="col" className="py-1 font-medium text-start">
                {t('records.impact.current')}
              </th>
            </tr>
          </thead>
          <tbody>
            {i.sample.map((s) => (
              <tr key={s.id} className="border-t border-subtle">
                <th scope="row" className="py-1 pe-3 text-start font-medium text-ink">
                  <bdi>{s.name}</bdi>
                </th>
                <td className="py-1 pe-3 text-fg">
                  <bdi dir="ltr">{s.folderPath}</bdi>
                </td>
                <td className="py-1 text-fg">{s.currentScheduleCode ?? t('records.impact.none')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * Assign a schedule to a template or a folder (from Admin → Retention) or to one document (from its Records tab): choose the target, read
 * the impact preview ("affects about N documents"), then confirm. The preview writes nothing.
 */
export function AssignDialog({
  schedule,
  schedules,
  fixed,
  onClose,
}: {
  schedule?: RetentionScheduleOutput;
  /** For a document: the schedules to choose from. */
  schedules?: RetentionScheduleOutput[];
  fixed?: AssignTarget;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const templates = useTemplates();
  const [kind, setKind] = useState<'template' | 'folder'>('template');
  const [picked, setPicked] = useState<AssignTarget | null>(null);
  const [scheduleId, setScheduleId] = useState(schedule?.id ?? schedules?.[0]?.id ?? '');
  const target = fixed ?? picked;
  const chosen = schedule ?? schedules?.find((s) => s.id === scheduleId);

  const assign = useMutation({
    mutationFn: () => assignRetentionSchedule(scheduleId, { targetType: target!.type, targetId: target!.id }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention-schedules'] });
      await qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).includes('/records') });
      toast({ tone: 'success', title: t('records.assign.done', { code: chosen?.code ?? '', target: target!.name }) });
      onClose();
    },
  });

  return (
    <Dialog title={t('records.assign.title', { code: chosen?.code ?? '' })} isOpen onOpenChange={(o) => !o && onClose()} size="lg">
      <div className="flex flex-col gap-4">
        {!schedule && schedules && (
          <Select label={t('records.assign.schedule')} selectedKey={scheduleId} onSelectionChange={(k) => setScheduleId(String(k))}>
            {schedules.map((s) => (
              <Option key={s.id} id={s.id} textValue={`${s.code} ${s.name}`}>
                {s.code} · {s.name}
              </Option>
            ))}
          </Select>
        )}
        {fixed ? (
          <p className="m-0 text-sm text-fg">{t('records.assign.toDocument', { name: fixed.name })}</p>
        ) : (
          <>
            <Select
              label={t('records.assign.targetType')}
              selectedKey={kind}
              onSelectionChange={(k) => {
                setKind(String(k) as 'template' | 'folder');
                setPicked(null);
              }}
            >
              <Option id="template" textValue={t('records.assign.template')}>
                {t('records.assign.template')}
              </Option>
              <Option id="folder" textValue={t('records.assign.folder')}>
                {t('records.assign.folder')}
              </Option>
            </Select>
            {kind === 'template' ? (
              templates.isPending ? (
                <Spinner label={t('app.loading')} />
              ) : (
                <Select
                  label={t('records.assign.template')}
                  placeholder={t('records.assign.chooseTemplate')}
                  selectedKey={picked?.id ?? null}
                  onSelectionChange={(k) => {
                    const tpl = templates.data?.items.find((x) => x.id === String(k));
                    if (tpl) setPicked({ type: 'template', id: tpl.id, name: tpl.name });
                  }}
                >
                  {(templates.data?.items ?? []).map((tpl) => (
                    <Option key={tpl.id} id={tpl.id} textValue={tpl.name}>
                      {tpl.name}
                    </Option>
                  ))}
                </Select>
              )
            ) : (
              <div className="flex flex-col gap-1">
                <p className="m-0 text-sm font-medium text-ink">{t('records.assign.folder')}</p>
                <div className="max-h-56 overflow-auto border border-subtle rounded-control p-1">
                  <FolderPicker
                    label={t('records.assign.folder')}
                    selected={picked?.type === 'folder' ? picked.id : null}
                    requireRight="readMeta"
                    onSelect={(f) => setPicked({ type: 'folder', id: f.id, name: f.name })}
                  />
                </div>
              </div>
            )}
          </>
        )}
        {target && chosen && <ImpactPanel key={`${chosen.id}:${target.type}:${target.id}`} scheduleId={chosen.id} target={target} />}
        {assign.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(assign.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button variant="primary" isDisabled={!target || !chosen} isPending={assign.isPending} onPress={() => assign.mutate()}>
            {t('records.assign.confirm')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** What a schedule is assigned to, with Remove. */
function AssignmentsDialog({ schedule, onClose }: { schedule: RetentionScheduleOutput; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const key = getListRetentionAssignmentsQueryKey(schedule.id);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => listRetentionAssignments(schedule.id, undefined, signal) });
  const remove = useMutation({
    mutationFn: (a: RetentionAssignmentOutput) => unassignRetentionSchedule(schedule.id, a.targetType, a.targetId),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention-schedules'] });
    },
    onError: (e) => toast({ tone: 'danger', title: t('records.assign.removeFailed'), description: problemMessage(e, t) }),
  });
  return (
    <Dialog
      title={t('records.assign.listTitle', { code: schedule.code })}
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => <Button onPress={close}>{t('items.close')}</Button>}
    >
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <p className="m-0 text-muted">{t('records.assign.none')}</p>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-col gap-2" aria-label={t('records.assign.listTitle', { code: schedule.code })}>
          {list.data.items.map((a) => (
            <li key={`${a.targetType}:${a.targetId}`} className="flex items-center gap-3 border-b border-subtle pb-2">
              <StatusPill className="normal-case">{t(`records.assign.type.${a.targetType}`)}</StatusPill>
              <span className="min-w-0 flex-1">
                <bdi className="text-ink font-medium">{a.targetName ?? a.targetId}</bdi>
                {a.targetPath && (
                  <span className="block text-xs text-muted">
                    <bdi dir="ltr">{a.targetPath}</bdi>
                  </span>
                )}
              </span>
              <Button onPress={() => remove.mutate(a)} isDisabled={remove.isPending} aria-label={t('records.assign.remove', { name: a.targetName ?? a.targetId })}>
                {t('records.assign.removeShort')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

/** Admin → Retention A7 (`records.manage`): the schedules, New / Edit, assignments with the impact preview. */
export function AdminRetentionPage() {
  const { t } = useTranslation();
  const access = useAccess();
  const allowed = access.can('records.manage');
  const qc = useQueryClient();
  const { toast } = useToast();
  const [editing, setEditing] = useState<RetentionScheduleOutput | 'new' | null>(null);
  const [assigning, setAssigning] = useState<RetentionScheduleOutput | null>(null);
  const [viewing, setViewing] = useState<RetentionScheduleOutput | null>(null);
  const params = { limit: 200 };
  const list = useQuery({
    queryKey: getListRetentionSchedulesQueryKey(params),
    queryFn: ({ signal }) => listRetentionSchedules(params, undefined, signal),
    enabled: allowed || access.isLoading,
  });
  const remove = useMutation({
    mutationFn: (s: RetentionScheduleOutput) => deleteRetentionSchedule(s.id),
    onSuccess: async (_r, s) => {
      await qc.invalidateQueries({ queryKey: ['/api/v1/retention-schedules'] });
      toast({ tone: 'success', title: t('records.admin.deletedToast', { code: s.code }) });
    },
    onError: (e, s) => toast({ tone: 'danger', title: t('records.admin.deleteFailed', { code: s.code }), description: problemMessage(e, t) }),
  });

  const columns = useMemo<DataTableColumn<RetentionScheduleOutput>[]>(
    () => [
      { id: 'code', header: t('records.admin.code'), isRowHeader: true, sortValue: (s) => s.code, cell: (s) => <span className="font-medium text-ink"><bdi>{s.code}</bdi></span> },
      { id: 'name', header: t('records.admin.name'), sortValue: (s) => s.name, cell: (s) => <bdi>{s.name}</bdi> },
      { id: 'trigger', header: t('records.admin.trigger'), cell: (s) => t(`records.trigger.${s.trigger}`) },
      { id: 'period', header: t('records.admin.period'), cell: (s) => <PeriodText parts={periodPartsOf(s)} /> },
      { id: 'action', header: t('records.admin.action'), cell: (s) => t(`records.action.${s.action}`) },
      {
        id: 'approval',
        header: t('records.admin.approval'),
        cell: (s) => (s.approvalRequired ? <StatusPill className="normal-case">{t('records.admin.approvalYes')}</StatusPill> : t('records.admin.approvalNo')),
      },
      {
        id: 'assignments',
        header: t('records.admin.assignments'),
        cell: (s) => t('records.admin.assignmentCounts', { templates: s.assignments.templates, folders: s.assignments.folders, documents: s.assignments.documents }),
      },
      {
        id: 'actions',
        header: t('records.admin.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (s) => (
          <span className="flex flex-wrap gap-2">
            <Button onPress={() => setEditing(s)} aria-label={t('records.admin.edit', { code: s.code })}>
              <Icon name="pencil" />
              {t('records.admin.editShort')}
            </Button>
            <Button onPress={() => setAssigning(s)} aria-label={t('records.admin.assign', { code: s.code })}>
              {t('records.admin.assignShort')}
            </Button>
            <Button onPress={() => setViewing(s)} aria-label={t('records.admin.viewAssignments', { code: s.code })}>
              {t('records.admin.viewShort')}
            </Button>
            <Button onPress={() => remove.mutate(s)} isDisabled={remove.isPending} aria-label={t('records.admin.delete', { code: s.code })}>
              <Icon name="trash" />
            </Button>
          </span>
        ),
      },
    ],
    [t, remove],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('records.admin.title')}
        actions={
          <Button variant="primary" onPress={() => setEditing('new')}>
            <Icon name="plus" />
            {t('records.admin.new')}
          </Button>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('records.admin.intro')}</p>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="shield" title={t('records.admin.emptyTitle')} description={t('records.admin.emptyBody')} />
        </div>
      ) : (
        <DataTable
          aria-label={t('records.admin.title')}
          columns={columns}
          rows={list.data.items}
          getRowId={(s) => s.id}
          getRowText={(s) => `${s.code} ${s.name}`}
          defaultSortDescriptor={{ column: 'code', direction: 'ascending' }}
        />
      )}
      {editing && <ScheduleDialog schedule={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {assigning && <AssignDialog schedule={assigning} onClose={() => setAssigning(null)} />}
      {viewing && <AssignmentsDialog schedule={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
