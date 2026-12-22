import {
  canMapField,
  loadMetadata,
  loadTemplate,
  templateQueryKey,
  type FormField,
  type FormTemplate,
  type FormValues,
  type MetadataView,
  type WithEtag,
} from '@dms/api-client';
import { Banner, Button, Dialog, Spinner, formatFieldValue } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { useFormMessages } from './queries';
import { intlLocale } from '../../app/i18n';

/* ------------------------------------------------------------------ conflict (412) */

export interface ConflictDialogProps {
  documentId: string;
  /** The fields of the form being saved. */
  fields: readonly FormField[];
  /** What the user tried to save. */
  mine: FormValues;
  /** Discard my edits and show theirs. */
  onReload: (latest: WithEtag<MetadataView>) => void;
  /** Save my values over theirs (with their ETag). */
  onOverwrite: (latest: WithEtag<MetadataView>) => void;
  onClose: () => void;
}

/**
 * Someone saved this document's metadata since it was loaded (412 `VERSION_CONFLICT`, UI plan §2 "reload /
 * compare"). Reload takes their version; Compare lists their values next to mine, then keeps theirs or saves mine.
 */
export function ConflictDialog({ documentId, fields, mine, onReload, onOverwrite, onClose }: ConflictDialogProps) {
  const { t, i18n } = useTranslation();
  const messages = useFormMessages();
  const [comparing, setComparing] = useState(false);
  const latest = useQuery({ queryKey: ['metadata-conflict', documentId], queryFn: ({ signal }) => loadMetadata(documentId, signal), gcTime: 0 });
  const theirs = latest.data?.data;
  const sameTemplate = !!theirs?.template && theirs.template.fields.length > 0 && fields.every((f) => theirs.template!.fields.some((g) => g.key === f.key));
  const rows = fields
    .filter((f) => !f.retired)
    .map((f) => {
      const a = formatFieldValue(f, theirs?.values[f.key], intlLocale(i18n.language), messages);
      const b = formatFieldValue(f, mine[f.key], intlLocale(i18n.language), messages);
      return { f, theirs: a, mine: b, differs: a !== b };
    });
  const by = theirs?.updatedBy?.displayName;

  return (
    <Dialog
      title={t('metadata.conflict.title')}
      isOpen
      role="alertdialog"
      isDismissable={false}
      size={comparing ? 'lg' : 'md'}
      onOpenChange={(o) => !o && onClose()}
      actions={() =>
        comparing ? (
          <>
            <Button onPress={onClose}>{t('items.cancel')}</Button>
            <Button onPress={() => latest.data && onReload(latest.data)} isDisabled={!latest.data}>
              {t('metadata.conflict.keepTheirs')}
            </Button>
            <Button variant="primary" onPress={() => latest.data && onOverwrite(latest.data)} isDisabled={!latest.data || !sameTemplate}>
              {t('metadata.conflict.saveMine')}
            </Button>
          </>
        ) : (
          <>
            <Button onPress={onClose}>{t('items.cancel')}</Button>
            <Button onPress={() => setComparing(true)} isDisabled={!latest.data}>
              {t('metadata.conflict.compare')}
            </Button>
            <Button variant="primary" onPress={() => latest.data && onReload(latest.data)} isDisabled={!latest.data}>
              {t('metadata.conflict.reload')}
            </Button>
          </>
        )
      }
    >
      <p className="m-0 mb-3">{by ? t('metadata.conflict.bodyBy', { name: by }) : t('metadata.conflict.body')}</p>
      {latest.isPending && <Spinner label={t('metadata.loading')} />}
      {latest.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(latest.error, t)}
        </Banner>
      )}
      {comparing && theirs && (
        <>
          {!sameTemplate && (
            <Banner tone="warning" title={t('metadata.conflict.templateChanged')}>
              {t('metadata.conflict.templateChangedBody', { name: theirs.template?.name ?? t('metadata.noTemplate') })}
            </Banner>
          )}
          <table className="w-full text-sm border-collapse mt-2">
            <caption className="sr-only">{t('metadata.conflict.tableCaption')}</caption>
            <thead>
              <tr className="text-start">
                <th scope="col" className="label-mono text-muted py-1 pe-3">
                  {t('metadata.conflict.field')}
                </th>
                <th scope="col" className="label-mono text-muted py-1 pe-3">
                  {by ? t('metadata.conflict.theirsBy', { name: by }) : t('metadata.conflict.theirs')}
                </th>
                <th scope="col" className="label-mono text-muted py-1">
                  {t('metadata.conflict.yours')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.f.key} className={r.differs ? 'bg-warning-tint' : undefined} data-testid={`conflict-row-${r.f.key}`}>
                  <th scope="row" className="text-start font-medium text-ink py-1.5 pe-3 align-top border-t border-subtle">
                    {r.f.label}
                    {r.differs && <span className="block text-xs font-normal text-warning">{t('metadata.conflict.differs')}</span>}
                  </th>
                  <td className="py-1.5 pe-3 align-top border-t border-subtle">{r.theirs}</td>
                  <td className="py-1.5 align-top border-t border-subtle">{r.mine}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ template change with field mapping */

export interface TemplateChangeDialogProps {
  current: MetadataView;
  targetId: string;
  isPending: boolean;
  error: unknown;
  onConfirm: (mapping: Record<string, string>) => void;
  onClose: () => void;
}

/** Default mapping: same key, else same label, when the types allow it and the old field holds a value. */
function defaultMapping(from: readonly FormField[], to: readonly FormField[], values: FormValues): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<string>();
  for (const nf of to.filter((f) => !f.retired)) {
    const match =
      from.find((of) => of.key === nf.key && canMapField(of, nf) && hasValue(values[of.key]) && !used.has(of.key)) ??
      from.find((of) => of.label.toLowerCase() === nf.label.toLowerCase() && canMapField(of, nf) && hasValue(values[of.key]) && !used.has(of.key));
    if (match) {
      out[nf.key] = match.key;
      used.add(match.key);
    }
  }
  return out;
}

const hasValue = (v: unknown) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0);

/**
 * Changing a document's template (UI plan 2.2): each field of the new template may take the value of a compatible
 * field of the old one; the dialog lists the values that will be dropped and asks for confirmation.
 */
export function TemplateChangeDialog({ current, targetId, isPending, error, onConfirm, onClose }: TemplateChangeDialogProps) {
  const { t, i18n } = useTranslation();
  const messages = useFormMessages();
  const idBase = useId();
  const target = useQuery({ queryKey: templateQueryKey(targetId), queryFn: ({ signal }) => loadTemplate(targetId, signal) });
  const from = useMemo(() => current.template?.fields ?? [], [current.template]);
  const to: FormTemplate | undefined = target.data?.data;
  const [mapping, setMapping] = useState<Record<string, string> | null>(null);
  const effective = mapping ?? (to ? defaultMapping(from, to.fields, current.values) : {});
  const withValues = from.filter((f) => hasValue(current.values[f.key]));
  const dropped = withValues.filter((f) => !Object.values(effective).includes(f.key));
  const name = to?.name ?? '…';

  return (
    <Dialog
      title={t('metadata.change.title', { name })}
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close}>{t('items.cancel')}</Button>
          <Button variant="primary" isPending={isPending} isDisabled={!to} onPress={() => onConfirm(effective)}>
            {t('metadata.change.confirm')}
          </Button>
        </>
      )}
    >
      {target.isPending && <Spinner label={t('metadata.loading')} />}
      {to && (
        <div className="flex flex-col gap-4">
          <p className="m-0">
            {current.template
              ? t('metadata.change.body', { from: current.template.name, to: to.name })
              : t('metadata.change.bodyNoTemplate', { to: to.name })}
          </p>
          {withValues.length > 0 ? (
            <table className="w-full text-sm border-collapse">
              <caption className="text-start label-mono text-muted pb-2">{t('metadata.change.mappingCaption')}</caption>
              <thead>
                <tr className="text-start">
                  <th scope="col" className="label-mono text-muted py-1 pe-3">
                    {t('metadata.change.newField', { name: to.name })}
                  </th>
                  <th scope="col" className="label-mono text-muted py-1">
                    {t('metadata.change.takeFrom')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {to.fields
                  .filter((f) => !f.retired)
                  .map((nf) => {
                    const choices = from.filter((of) => canMapField(of, nf) && hasValue(current.values[of.key]));
                    const selectId = `${idBase}-${nf.key}`;
                    return (
                      <tr key={nf.key}>
                        <th scope="row" className="text-start font-medium text-ink py-1.5 pe-3 border-t border-subtle">
                          <label htmlFor={selectId}>{nf.label}</label>
                          <span className="block text-xs text-muted font-normal">{t(`templates.types.${nf.type}`)}</span>
                        </th>
                        <td className="py-1.5 border-t border-subtle">
                          <select
                            id={selectId}
                            value={effective[nf.key] ?? ''}
                            disabled={choices.length === 0}
                            onChange={(e) => {
                              const next = { ...effective };
                              if (e.target.value) {
                                for (const k of Object.keys(next)) if (next[k] === e.target.value) delete next[k];
                                next[nf.key] = e.target.value;
                              } else delete next[nf.key];
                              setMapping(next);
                            }}
                            className="h-control px-2 rounded-control border border-control bg-surface text-ink text-sm w-full disabled:opacity-60"
                          >
                            <option value="">{choices.length ? t('metadata.change.leaveEmpty') : t('metadata.change.noCompatible')}</option>
                            {choices.map((of) => (
                              <option key={of.key} value={of.key}>
                                {of.label}: {formatFieldValue(of, current.values[of.key], intlLocale(i18n.language), messages)}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          ) : (
            <p className="m-0 text-muted">{t('metadata.change.nothingToMap')}</p>
          )}
          {dropped.length > 0 && (
            <Banner tone="warning" title={t('metadata.change.droppedTitle', { count: dropped.length })}>
              <ul className="m-0 ps-4">
                {dropped.map((f) => (
                  <li key={f.key}>
                    {f.label}: {formatFieldValue(f, current.values[f.key], intlLocale(i18n.language), messages)}
                  </li>
                ))}
              </ul>
              <p className="m-0 mt-1">{t('metadata.change.droppedHelp')}</p>
            </Banner>
          )}
        </div>
      )}
      {(target.error || error) != null && (
        <Banner tone="danger" role="alert">
          {problemMessage(target.error ?? error, t)}
        </Banner>
      )}
    </Dialog>
  );
}
