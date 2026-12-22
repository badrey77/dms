import {
  FIELD_TYPES,
  createFormTemplate,
  isApiError,
  isValidKey,
  keyFromLabel,
  loadTemplate,
  saveTemplate,
  templateQueryKey,
  type FieldType,
  type FormTemplate,
  type TemplateFieldInput,
  type WithEtag,
} from '@dms/api-client';
import {
  Banner,
  Button,
  Checkbox,
  Dialog,
  DynamicForm,
  ErrorState,
  Icon,
  IconButton,
  Link,
  LinkButton,
  Option,
  Select,
  Spinner,
  StatusPill,
  TextAreaField,
  TextField,
  useDynamicForm,
  useToast,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { isVersionConflict, problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { useFormMessages } from '../metadata/queries';
import { templateHref } from './AdminTemplatesPage';

/* ------------------------------------------------------------------ draft model */

/** A field being edited. `id` set = saved on the server: key, type (long text included) and multi are then locked (D-21). */
interface DraftField extends TemplateFieldInput {
  uid: string;
  inUse: boolean;
  /** Options already saved (they cannot be removed). */
  savedOptions: string[];
}

let uidSeq = 0;
const nextUid = () => `f${++uidSeq}`;

function fromTemplate(t: FormTemplate): DraftField[] {
  return [...t.fields]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((f) => ({
      uid: nextUid(),
      id: f.id,
      key: f.key,
      label: f.label,
      type: f.type,
      required: f.required,
      multi: f.multi,
      multiline: f.multiline,
      description: f.description,
      validation: { ...f.validation },
      retired: f.retired,
      inUse: f.inUse,
      savedOptions: f.validation.enum ?? [],
    }));
}

const toInput = ({ uid: _u, inUse: _i, savedOptions: _s, ...f }: DraftField): TemplateFieldInput => f;

function emptyField(): DraftField {
  return {
    uid: nextUid(),
    key: '',
    label: '',
    type: 'text',
    required: false,
    multi: false,
    multiline: false,
    description: null,
    validation: {},
    retired: false,
    inUse: false,
    savedOptions: [],
  };
}

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/* ------------------------------------------------------------------ field dialog */

const numOrNull = (s: string): number | null => (s.trim() === '' || Number.isNaN(Number(s)) ? null : Number(s));

function FieldDialog({ field, others, onSave, onClose }: { field: DraftField; others: DraftField[]; onSave: (f: DraftField) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const saved = !!field.id;
  const [label, setLabel] = useState(field.label);
  const [key, setKey] = useState(field.key);
  const [keyTouched, setKeyTouched] = useState(!!field.key);
  const [type, setType] = useState<FieldType>(field.type);
  const [required, setRequired] = useState(field.required);
  const [multi, setMulti] = useState(field.multi);
  const [multiline, setMultiline] = useState(field.multiline);
  const [description, setDescription] = useState(field.description ?? '');
  const [regex, setRegex] = useState(field.validation.regex ?? '');
  const [min, setMin] = useState(field.validation.min != null ? String(field.validation.min) : '');
  const [max, setMax] = useState(field.validation.max != null ? String(field.validation.max) : '');
  const [currency, setCurrency] = useState(field.validation.currency ?? 'EUR');
  const [options, setOptions] = useState((field.validation.enum ?? []).join('\n'));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const effectiveKey = keyTouched ? key : keyFromLabel(label);
  const lockedNote = saved ? t('templates.field.lockedNote') : undefined;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    const optionList = options
      .split('\n')
      .map((o) => o.trim())
      .filter(Boolean);
    if (!label.trim()) errs.label = t('templates.field.labelRequired');
    if (!isValidKey(effectiveKey)) errs.key = t('templates.field.keyInvalid');
    else if (others.some((o) => o.key === effectiveKey)) errs.key = t('templates.field.keyTaken', { key: effectiveKey });
    if (type === 'enum' && optionList.length === 0) errs.options = t('templates.field.optionsRequired');
    const removed = field.savedOptions.filter((o) => !optionList.includes(o));
    if (type === 'enum' && removed.length) errs.options = t('templates.field.optionsRemoved', { options: removed.join(', ') });
    if (regex) {
      try {
        new RegExp(regex);
      } catch {
        errs.regex = t('templates.field.regexInvalid');
      }
    }
    if (min.trim() && numOrNull(min) === null) errs.min = t('templates.field.numberInvalid');
    if (max.trim() && numOrNull(max) === null) errs.max = t('templates.field.numberInvalid');
    if (!errs.min && !errs.max && numOrNull(min) !== null && numOrNull(max) !== null && numOrNull(min)! > numOrNull(max)!) errs.max = t('templates.field.maxBelowMin');
    if (type === 'money' && !/^[A-Z]{3}$/.test(currency)) errs.currency = t('templates.field.currencyInvalid');
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const hasRange = type === 'number' || type === 'money' || (type === 'text' && !multiline);
    onSave({
      ...field,
      label: label.trim(),
      key: effectiveKey,
      type,
      required,
      multi: (type === 'enum' || type === 'user') && multi,
      multiline: type === 'text' && multiline,
      description: description.trim() || null,
      validation: {
        ...(type === 'text' || type === 'lookup' ? { regex: regex || null } : {}),
        ...(hasRange ? { min: numOrNull(min), max: numOrNull(max) } : {}),
        ...(type === 'money' ? { currency } : {}),
        ...(type === 'enum' ? { enum: optionList } : {}),
      },
    });
  };

  return (
    <Dialog title={field.label ? t('templates.field.editTitle', { name: field.label }) : t('templates.field.newTitle')} isOpen size="lg" onOpenChange={(o) => !o && onClose()}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        {saved && (
          <Banner tone="info" title={t('templates.field.lockedTitle')}>
            <span id="field-locked-note">{lockedNote}</span>
          </Banner>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <TextField label={t('templates.field.label')} value={label} onChange={setLabel} isRequired isInvalid={!!errors.label} errorMessage={errors.label} />
          <TextField
            label={t('templates.key')}
            description={saved ? t('templates.field.locked') : t('templates.field.keyHelp')}
            value={effectiveKey}
            onChange={(v) => {
              setKey(v);
              setKeyTouched(true);
            }}
            isDisabled={saved}
            isRequired
            isInvalid={!!errors.key}
            errorMessage={errors.key}
            className="font-mono"
          />
          <Select
            label={t('templates.field.type')}
            description={saved ? t('templates.field.locked') : undefined}
            selectedKey={type}
            onSelectionChange={(k) => k && setType(k as FieldType)}
            isDisabled={saved}
          >
            {FIELD_TYPES.map((ft) => (
              <Option key={ft} id={ft} textValue={t(`templates.types.${ft}`)}>
                {t(`templates.types.${ft}`)}
              </Option>
            ))}
          </Select>
          <TextField label={t('templates.field.description')} value={description} onChange={setDescription} />
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <Checkbox isSelected={required} onChange={setRequired}>
            {t('templates.field.required')}
          </Checkbox>
          {type === 'text' && (
            <Checkbox isSelected={multiline} onChange={setMultiline} isDisabled={saved} aria-describedby={saved ? 'field-locked-note' : undefined}>
              {t('templates.field.multiline')}
            </Checkbox>
          )}
          {(type === 'enum' || type === 'user') && (
            <Checkbox isSelected={multi} onChange={setMulti} isDisabled={saved} aria-describedby={saved ? 'field-locked-note' : undefined}>
              {t('templates.field.multi')}
            </Checkbox>
          )}
        </div>
        {(type === 'text' || type === 'lookup') && (
          <TextField
            label={t('templates.field.regex')}
            description={t('templates.field.regexHelp')}
            value={regex}
            onChange={setRegex}
            isInvalid={!!errors.regex}
            errorMessage={errors.regex}
            className="font-mono"
          />
        )}
        {(type === 'number' || type === 'money' || (type === 'text' && !multiline)) && (
          <div className="grid gap-3 md:grid-cols-2">
            <TextField
              label={type === 'text' ? t('templates.field.minLength') : t('templates.field.min')}
              inputMode="decimal"
              value={min}
              onChange={setMin}
              isInvalid={!!errors.min}
              errorMessage={errors.min}
            />
            <TextField
              label={type === 'text' ? t('templates.field.maxLength') : t('templates.field.max')}
              inputMode="decimal"
              value={max}
              onChange={setMax}
              isInvalid={!!errors.max}
              errorMessage={errors.max}
            />
          </div>
        )}
        {type === 'money' && (
          <TextField
            label={t('templates.field.currency')}
            description={saved ? t('templates.field.locked') : t('templates.field.currencyHelp')}
            value={currency}
            onChange={(v) => setCurrency(v.toUpperCase())}
            isDisabled={saved}
            maxLength={3}
            isInvalid={!!errors.currency}
            errorMessage={errors.currency}
          />
        )}
        {type === 'enum' && (
          <TextAreaField
            label={t('templates.field.options')}
            description={saved ? t('templates.field.optionsHelpSaved') : t('templates.field.optionsHelp')}
            value={options}
            onChange={setOptions}
            rows={4}
            isRequired
            isInvalid={!!errors.options}
            errorMessage={errors.options}
          />
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary">
            {field.label ? t('templates.field.apply') : t('templates.field.add')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ field list (keyboard + drag reorder) */

function FieldList({
  fields,
  onChange,
  onEdit,
}: {
  fields: DraftField[];
  onChange: (fields: DraftField[]) => void;
  onEdit: (f: DraftField) => void;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLOListElement>(null);
  const [announce, setAnnounce] = useState('');
  const [pendingFocus, setPendingFocus] = useState<{ uid: string; control: string } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  // Reordering moves DOM nodes, which drops focus: put it back on the same control of the moved row.
  useEffect(() => {
    if (!pendingFocus) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-uid="${pendingFocus.uid}"]`);
    const target = row?.querySelector<HTMLElement>(`[data-control="${pendingFocus.control}"]:not([disabled])`) ?? row?.querySelector<HTMLElement>('[data-control="grip"]');
    target?.focus();
    setPendingFocus(null);
  }, [pendingFocus, fields]);

  const moveTo = (uid: string, to: number, control: string) => {
    const from = fields.findIndex((f) => f.uid === uid);
    if (from < 0 || to < 0 || to >= fields.length || to === from) return;
    const next = move(fields, from, to);
    onChange(next);
    setAnnounce(t('templates.moved', { name: next[to]!.label, position: to + 1, count: next.length }));
    setPendingFocus({ uid, control });
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLLIElement>, uid: string, index: number) => {
    const control = (e.target as HTMLElement).dataset.control ?? 'grip';
    // Alt+↑/↓ anywhere in the row; plain ↑/↓ on the reorder handle.
    if ((e.altKey || control === 'grip') && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveTo(uid, index + (e.key === 'ArrowUp' ? -1 : 1), control);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    if (dragging && dropIndex !== null) {
      const from = fields.findIndex((f) => f.uid === dragging);
      moveTo(dragging, dropIndex > from ? dropIndex - 1 : dropIndex, 'grip');
    }
    setDragging(null);
    setDropIndex(null);
  };

  if (fields.length === 0) return <p className="m-0 text-sm text-muted">{t('templates.noFields')}</p>;

  return (
    <>
      <p id="reorder-help" className="m-0 text-xs text-muted">
        {t('templates.reorderHelp')}
      </p>
      <ol ref={listRef} aria-label={t('templates.fields')} aria-describedby="reorder-help" className="m-0 p-0 list-none flex flex-col" onDragOver={(e) => dragging && e.preventDefault()} onDrop={onDrop}>
        {fields.map((f, i) => (
          // The row only receives key events bubbling from its own buttons (Alt+↑/↓) and drag-over events; every
          // action also has a focusable button, so the row itself needs no role.
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
          <li
            key={f.uid}
            data-uid={f.uid}
            aria-label={f.label}
            onKeyDown={(e) => onRowKeyDown(e, f.uid, i)}
            onDragOver={(e) => {
              if (!dragging) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              setDropIndex(e.clientY < r.top + r.height / 2 ? i : i + 1);
            }}
            className={[
              'flex items-center gap-2 py-2 px-2 border-t border-subtle bg-surface',
              f.retired ? 'opacity-70' : '',
              dragging === f.uid ? 'opacity-50' : '',
              dropIndex === i && dragging ? 'shadow-[inset_0_2px_0_var(--color-primary)]' : '',
              dropIndex === i + 1 && i === fields.length - 1 && dragging ? 'shadow-[inset_0_-2px_0_var(--color-primary)]' : '',
            ].join(' ')}
          >
            <button
              type="button"
              data-control="grip"
              draggable
              onDragStart={(e) => {
                setDragging(f.uid);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', f.label);
              }}
              onDragEnd={() => {
                setDragging(null);
                setDropIndex(null);
              }}
              aria-label={t('templates.reorder', { name: f.label })}
              aria-describedby="reorder-help"
              aria-keyshortcuts="ArrowUp ArrowDown Alt+ArrowUp Alt+ArrowDown"
              className="inline-flex items-center justify-center w-7 h-7 rounded-control text-muted hover:bg-hover cursor-grab"
            >
              <Icon name="grip" />
            </button>
            <span className="label-mono text-muted w-6 text-end" aria-hidden="true">
              {i + 1}
            </span>
            <span className="flex flex-col min-w-0 flex-1">
              <span className="text-sm font-medium text-ink truncate" data-testid="field-label">
                {f.label}
                {f.required && <span className="text-danger" aria-label={t('templates.field.required')}> *</span>}
              </span>
              <span className="text-xs text-muted">
                <span dir="ltr" className="font-mono">{f.key}</span> · {t(`templates.types.${f.type}`)}
                {f.multi ? ` · ${t('templates.field.multi')}` : ''}
                {f.multiline ? ` · ${t('templates.field.multiline')}` : ''}
                {f.validation.regex ? ` · ${f.validation.regex}` : ''}
              </span>
            </span>
            <span className="flex gap-1 flex-wrap justify-end">
              {!f.id && <StatusPill tone="primary">{t('templates.badgeNew')}</StatusPill>}
              {f.id && <StatusPill icon="lock">{f.inUse ? t('templates.badgeInUse') : t('templates.badgeSaved')}</StatusPill>}
              {f.retired && <StatusPill tone="warning">{t('templates.badgeRetired')}</StatusPill>}
            </span>
            <IconButton data-control="up" aria-label={t('templates.moveUp', { name: f.label })} variant="ghost" isDisabled={i === 0} onPress={() => moveTo(f.uid, i - 1, 'up')}>
              <Icon name="arrow-up" />
            </IconButton>
            <IconButton
              data-control="down"
              aria-label={t('templates.moveDown', { name: f.label })}
              variant="ghost"
              isDisabled={i === fields.length - 1}
              onPress={() => moveTo(f.uid, i + 1, 'down')}
            >
              <Icon name="arrow-down" />
            </IconButton>
            <IconButton data-control="edit" aria-label={t('templates.editField', { name: f.label })} variant="ghost" onPress={() => onEdit(f)}>
              <Icon name="pencil" />
            </IconButton>
            {f.id ? (
              <Button data-control="retire" variant="ghost" onPress={() => onChange(fields.map((x) => (x.uid === f.uid ? { ...x, retired: !x.retired } : x)))}>
                {f.retired ? t('templates.restoreField') : t('templates.retireField')}
              </Button>
            ) : (
              <IconButton data-control="remove" aria-label={t('templates.removeField', { name: f.label })} variant="ghost" onPress={() => onChange(fields.filter((x) => x.uid !== f.uid))}>
                <Icon name="trash" />
              </IconButton>
            )}
          </li>
        ))}
      </ol>
      <p role="status" className="sr-only">
        {announce}
      </p>
    </>
  );
}

/* ------------------------------------------------------------------ preview */

function PreviewDialog({ name, fields, onClose }: { name: string; fields: DraftField[]; onClose: () => void }) {
  const { t } = useTranslation();
  const messages = useFormMessages();
  const defs = useMemo(() => fields.filter((f) => !f.retired).map(toInput), [fields]);
  const form = useDynamicForm({ fields: defs, messages });
  const [valid, setValid] = useState(false);
  return (
    <Dialog title={t('templates.previewTitle', { name: name || t('templates.untitled') })} isOpen size="lg" onOpenChange={(o) => !o && onClose()}>
      <p className="m-0 mb-4 text-sm text-muted">{t('templates.previewHelp')}</p>
      {defs.length === 0 ? (
        <p className="m-0 text-muted">{t('templates.noFields')}</p>
      ) : (
        <DynamicForm form={form} aria-label={t('templates.previewForm')} columns={2} onSubmit={() => setValid(true)}>
          {valid && (
            <Banner tone="success" role="status">
              {t('templates.previewValid')}
            </Banner>
          )}
          <div className="flex justify-end gap-2">
            <Button onPress={onClose}>{t('templates.closePreview')}</Button>
            <Button type="submit" variant="primary" onPress={() => setValid(false)}>
              {t('templates.previewCheck')}
            </Button>
          </div>
        </DynamicForm>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ page */

function errorList(error: unknown, fields: DraftField[], t: (k: string, o?: Record<string, unknown>) => string) {
  if (!isApiError(error)) return { key: undefined, name: undefined, list: [] as string[] };
  const items = (error.problem.errors as Array<{ path: string; message: string }> | undefined) ?? [];
  let key: string | undefined;
  let name: string | undefined;
  const list: string[] = [];
  for (const e of items) {
    if (e.path === 'key') key = e.message;
    else if (e.path === 'name') name = e.message;
    else {
      const m = /^fields(?:\.(\d+)|\[(\d+)\])/.exec(e.path);
      const f = m ? fields[Number(m[1] ?? m[2])] : undefined;
      list.push(f ? t('templates.fieldError', { name: f.label, message: e.message }) : e.message);
    }
  }
  return { key, name, list };
}

function Editor({ loaded }: { loaded: WithEtag<FormTemplate> | null }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const isNew = !loaded;
  const [etag, setEtag] = useState(loaded?.etag ?? null);
  const [name, setName] = useState(loaded?.data.name ?? '');
  const [key, setKey] = useState(loaded?.data.key ?? '');
  const [keyTouched, setKeyTouched] = useState(!isNew);
  const [description, setDescription] = useState(loaded?.data.description ?? '');
  const [retired, setRetired] = useState(loaded?.data.status === 'retired');
  const [fields, setFields] = useState<DraftField[]>(() => (loaded ? fromTemplate(loaded.data) : []));
  const [editing, setEditing] = useState<DraftField | null>(null);
  const [preview, setPreview] = useState(false);
  const [localErrors, setLocalErrors] = useState<{ name?: string; key?: string }>({});
  const effectiveKey = keyTouched ? key : keyFromLabel(name);

  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, fields: fields.map(toInput) };
      return isNew ? createFormTemplate({ ...body, key: effectiveKey }) : saveTemplate(loaded.data, etag, { ...body, status: retired ? 'retired' : 'active' });
    },
    onSuccess: async (result) => {
      qc.setQueryData(templateQueryKey(result.data.id), result);
      await qc.invalidateQueries({ queryKey: ['/api/v1/templates'] });
      toast({ tone: 'success', title: t(isNew ? 'templates.created' : 'templates.saved', { name: result.data.name }) });
      if (isNew) void navigate(templateHref(result.data.id), { replace: true });
      else {
        setEtag(result.etag);
        setFields(fromTemplate(result.data));
      }
    },
  });
  const server = errorList(save.error, fields, t);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const errs: { name?: string; key?: string } = {};
    if (!name.trim()) errs.name = t('templates.nameRequired');
    if (isNew && !isValidKey(effectiveKey)) errs.key = t('templates.field.keyInvalid');
    setLocalErrors(errs);
    if (!Object.keys(errs).length) save.mutate();
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={isNew ? t('templates.newTitle') : t('templates.editTitle', { name: loaded.data.name })}
        before={
          <Link href="/admin/templates" className="inline-flex items-center gap-1 text-sm w-fit">
            <Icon name="arrow-left" size={14} />
            {t('templates.back')}
          </Link>
        }
        actions={
          <>
            {!isNew && loaded && (
              <LinkButton href={`/admin/templates/${encodeURIComponent(loaded.data.id)}/autofile`}>
                <Icon name="activity" />
                {t('rules.open')}
              </LinkButton>
            )}
            <Button onPress={() => setPreview(true)}>
              <Icon name="search" />
              {t('templates.preview')}
            </Button>
            <Button type="submit" form="template-form" variant="primary" isPending={save.isPending}>
              {isNew ? t('templates.create') : t('admin.save')}
            </Button>
          </>
        }
      />
      {!isNew && (
        <Banner tone="info" title={t('templates.additiveTitle')}>
          {t('templates.additiveBody')}
        </Banner>
      )}
      <form id="template-form" noValidate onSubmit={submit} className="flex flex-col gap-4 bg-surface border border-subtle rounded-card p-4">
        <div className="grid gap-3 md:grid-cols-2">
          <TextField
            label={t('templates.name')}
            value={name}
            onChange={setName}
            isRequired
            isInvalid={!!(localErrors.name ?? server.name)}
            errorMessage={localErrors.name ?? server.name}
          />
          <TextField
            label={t('templates.key')}
            description={isNew ? t('templates.keyHelp') : t('templates.keyLocked')}
            value={effectiveKey}
            onChange={(v) => {
              setKey(v);
              setKeyTouched(true);
            }}
            isDisabled={!isNew}
            isRequired
            isInvalid={!!(localErrors.key ?? server.key)}
            errorMessage={localErrors.key ?? server.key}
            className="font-mono"
          />
        </div>
        <TextAreaField label={t('templates.description')} value={description} onChange={setDescription} rows={2} />
        {!isNew && (
          <Checkbox isSelected={retired} onChange={setRetired}>
            {t('templates.retireTemplate')}
          </Checkbox>
        )}
      </form>

      <section aria-labelledby="fields-title" className="flex flex-col gap-2 bg-surface border border-subtle rounded-card p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 id="fields-title" className="m-0 text-base font-semibold text-ink">
            {t('templates.fields')} <span className="text-muted font-normal">({fields.length})</span>
          </h2>
          <Button onPress={() => setEditing(emptyField())}>
            <Icon name="plus" />
            {t('templates.addField')}
          </Button>
        </div>
        <FieldList fields={fields} onChange={setFields} onEdit={setEditing} />
      </section>

      {save.error && (
        <Banner
          tone="danger"
          role="alert"
          title={isVersionConflict(save.error) ? t('templates.conflictTitle') : t('templates.saveFailed')}
          actions={
            isVersionConflict(save.error) ? (
              <Button
                onPress={() => {
                  void qc.invalidateQueries({ queryKey: templateQueryKey(loaded!.data.id) });
                  save.reset();
                }}
              >
                {t('templates.reload')}
              </Button>
            ) : undefined
          }
        >
          {isVersionConflict(save.error) ? (
            t('templates.conflictBody')
          ) : server.list.length ? (
            <ul className="m-0 ps-4">
              {server.list.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          ) : server.key || server.name ? null : (
            problemMessage(save.error, t)
          )}
        </Banner>
      )}

      {editing && (
        <FieldDialog
          field={editing}
          others={fields.filter((f) => f.uid !== editing.uid)}
          onClose={() => setEditing(null)}
          onSave={(f) => {
            setFields((list) => (list.some((x) => x.uid === f.uid) ? list.map((x) => (x.uid === f.uid ? f : x)) : [...list, f]));
            setEditing(null);
          }}
        />
      )}
      {preview && <PreviewDialog name={name} fields={fields} onClose={() => setPreview(false)} />}
    </div>
  );
}

/** Admin → Templates → New / Edit (A3, T4.42). */
export function TemplateEditorPage() {
  const { t } = useTranslation();
  const access = useAccess();
  const { templateId } = useParams();
  const isNew = !templateId || templateId === 'new';
  const query = useQuery({
    queryKey: templateQueryKey(templateId ?? ''),
    queryFn: ({ signal }) => loadTemplate(templateId!, signal),
    enabled: !isNew,
    staleTime: Infinity,
  });
  if (!access.isLoading && !access.can('admin.templates')) return <ForbiddenPage />;
  if (access.isLoading || (!isNew && query.isPending)) return <Spinner label={t('templates.loading')} />;
  if (!isNew && query.error) {
    if (isApiError(query.error) && query.error.status === 404) return <ErrorState headingLevel={1} title={t('templates.notFound')} />;
    throw query.error;
  }
  // Remount on another template or after a reload (new ETag).
  return <Editor key={isNew ? 'new' : `${templateId}:${query.data?.etag}`} loaded={isNew ? null : query.data!} />;
}
