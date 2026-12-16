import type { Annotation, RedactionReason, Stamp } from '@dms/api-client';
import { Button, Dialog, TextAreaField } from '@dms/ui';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { REDACTION_REASONS, annotationText, redactionComment } from './model';

const selectClass =
  'h-control px-2 rounded-control border border-control bg-surface text-ink text-sm';

/** Marker colours offered for highlights and rectangles (lowercase #rrggbb, as the API wants). */
export const COLOR_CHOICES = [
  '#ffe98a',
  '#8fd694',
  '#7fb6ff',
  '#ff9aa8',
  '#2563eb',
  '#c0392b',
] as const;
const COLOR_KEYS: Record<string, string> = {
  '#ffe98a': 'yellow',
  '#8fd694': 'green',
  '#7fb6ff': 'lightBlue',
  '#ff9aa8': 'pink',
  '#2563eb': 'blue',
  '#c0392b': 'red',
};

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">
        {label}
      </label>
      {children}
    </div>
  );
}

export function ReasonSelect({
  value,
  onChange,
  id = 'redaction-reason',
}: {
  value: RedactionReason;
  onChange: (v: RedactionReason) => void;
  id?: string;
}) {
  const { t } = useTranslation();
  return (
    <Field id={id} label={t('annotations.reason')}>
      <select
        id={id}
        className={selectClass}
        value={value}
        onChange={(e) => onChange(e.target.value as RedactionReason)}
      >
        {REDACTION_REASONS.map((r) => (
          <option key={r} value={r}>
            {t(`annotations.reasons.${r}`)}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function StampSelect({
  stamps,
  value,
  onChange,
  id = 'stamp-select',
  label,
}: {
  stamps: readonly Stamp[];
  value: string;
  onChange: (id: string) => void;
  id?: string;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <Field id={id} label={label ?? t('annotations.stamp')}>
      <select
        id={id}
        className={selectClass}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {stamps.map((s) => (
          <option key={s.id} value={s.id}>
            {s.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

interface BaseProps {
  onClose: () => void;
  isPending: boolean;
  error?: string | null;
}

/** New note: the text goes in `payload.text` (1–5000 characters). */
export function NoteDialog({
  initial = '',
  onSubmit,
  onClose,
  isPending,
  error,
}: BaseProps & { initial?: string; onSubmit: (text: string) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(initial);
  return (
    <Dialog
      isOpen
      title={t('annotations.noteTitle')}
      onOpenChange={(open) => !open && !isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={isPending}>
            {t('items.cancel')}
          </Button>
          <Button
            variant="primary"
            isPending={isPending}
            isDisabled={text.trim() === ''}
            onPress={() => onSubmit(text.trim())}
          >
            {t('annotations.addNote')}
          </Button>
        </>
      )}
    >
      <TextAreaField
        label={t('annotations.noteText')}
        value={text}
        onChange={setText}
        maxLength={5000}
       
      />
      {error && <p className="m-0 mt-2 text-danger text-sm">{error}</p>}
    </Dialog>
  );
}

/** Reason code (required) and an optional comment for a redaction mark; the mark stays pending. */
export function RedactionDialog({
  onSubmit,
  onClose,
  isPending,
  error,
}: BaseProps & { onSubmit: (reasonCode: RedactionReason, comment: string) => void }) {
  const { t } = useTranslation();
  const [reason, setReason] = useState<RedactionReason>('pii');
  const [comment, setComment] = useState('');
  return (
    <Dialog
      isOpen
      title={t('annotations.redactionTitle')}
      onOpenChange={(open) => !open && !isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={isPending}>
            {t('items.cancel')}
          </Button>
          <Button
            variant="primary"
            isPending={isPending}
            onPress={() => onSubmit(reason, comment.trim())}
          >
            {t('annotations.addRedaction')}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm">{t('annotations.redactionLater')}</p>
        <ReasonSelect value={reason} onChange={setReason} />
        <TextAreaField
          label={t('annotations.comment')}
          value={comment}
          onChange={setComment}
          rows={2}
        />
        {error && <p className="m-0 text-danger text-sm">{error}</p>}
      </div>
    </Dialog>
  );
}

export interface EditPatch {
  payload?: Record<string, unknown>;
  color?: string | null;
}

/** Edit an annotation: note text, redaction reason and comment, which stamp, or a marker colour. */
export function EditDialog({
  annotation,
  stamps,
  onSubmit,
  onClose,
  isPending,
  error,
}: BaseProps & {
  annotation: Annotation;
  stamps: readonly Stamp[];
  onSubmit: (patch: EditPatch) => void;
}) {
  const { t } = useTranslation();
  const a = annotation;
  const payload = a.payload as unknown as Record<string, unknown>;
  const [text, setText] = useState(annotationText(a));
  const [reason, setReason] = useState<RedactionReason>(
    (payload.reasonCode as RedactionReason) ?? 'pii',
  );
  const [comment, setComment] = useState(redactionComment(a));
  const [stampId, setStampId] = useState(String(payload.stampId ?? stamps[0]?.id ?? ''));
  const [color, setColor] = useState(a.color ?? COLOR_CHOICES[0]);
  const invalid = a.type === 'note' && text.trim() === '';
  const submit = () => {
    if (a.type === 'note') onSubmit({ payload: { text: text.trim() } });
    else if (a.type === 'highlight') onSubmit({ payload: { text: text.trim() }, color });
    else if (a.type === 'redaction')
      onSubmit({ payload: { reasonCode: reason, comment: comment.trim() } });
    else if (a.type === 'stamp') onSubmit({ payload: { stampId } });
    else onSubmit({ color });
  };
  return (
    <Dialog
      isOpen
      title={t('annotations.editTitle', { type: t(`annotations.types.${a.type}`) })}
      onOpenChange={(open) => !open && !isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={isPending}>
            {t('items.cancel')}
          </Button>
          <Button variant="primary" isPending={isPending} isDisabled={invalid} onPress={submit}>
            {t('annotations.save')}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        {(a.type === 'note' || a.type === 'highlight') && (
          <TextAreaField
            label={t('annotations.noteText')}
            value={text}
            onChange={setText}
            maxLength={5000}
           
          />
        )}
        {a.type === 'redaction' && (
          <>
            <ReasonSelect value={reason} onChange={setReason} id="edit-reason" />
            <TextAreaField
              label={t('annotations.comment')}
              value={comment}
              onChange={setComment}
              rows={2}
            />
          </>
        )}
        {a.type === 'stamp' && (
          <StampSelect stamps={stamps} value={stampId} onChange={setStampId} id="edit-stamp" />
        )}
        {(a.type === 'highlight' || a.type === 'rectangle') && (
          <Field id="edit-color" label={t('annotations.color')}>
            <select
              id="edit-color"
              className={selectClass}
              value={color}
              onChange={(e) => setColor(e.target.value)}
            >
              {COLOR_CHOICES.map((c) => (
                <option key={c} value={c}>
                  {t(`annotations.colors.${COLOR_KEYS[c]}`)}
                </option>
              ))}
            </select>
          </Field>
        )}
        {error && <p className="m-0 text-danger text-sm">{error}</p>}
      </div>
    </Dialog>
  );
}
