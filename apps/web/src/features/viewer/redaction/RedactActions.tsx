import {
  applyRedactions,
  createAnnotation,
  findDocumentText,
  type RedactionReason,
  type TextMatch,
} from '@dms/api-client';
import { Banner, Button, Checkbox, Dialog, Icon, Spinner, TextAreaField, TextField, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../../lib/problems';
import { ReasonSelect } from '../annotations/AnnotationDialogs';
import { useAnnotationsApi } from '../annotations/AnnotationsContext';
import { useRedaction } from './RedactionContext';

/** Marks of the version that the next "Apply redactions" will burn. */
export const usePendingMarks = () => {
  const api = useAnnotationsApi();
  return api?.items.filter((a) => a.type === 'redaction' && a.status === 'pending') ?? [];
};

/**
 * "Find & redact…" and "Apply redactions" of the viewer's Redact group (T11.40, REDACT right, current version).
 * Find & redact looks a phrase up (`GET …/text/find`), lists the matches with their page and creates a pending mark per
 * selected match; Apply redactions asks for a reason and calls `POST …/redactions/apply`.
 */
export function RedactActions() {
  const { t } = useTranslation();
  const api = useAnnotationsApi();
  const red = useRedaction();
  const pending = usePendingMarks();
  const [open, setOpen] = useState<null | 'find' | 'apply'>(null);
  if (!api || !api.canRedact) return null;
  const busy = !!red?.activeRun;
  return (
    <>
      <span className="h-5 border-l border-subtle mx-1" aria-hidden="true" />
      <Button onPress={() => setOpen('find')} isDisabled={busy}>
        <Icon name="search" />
        {t('redaction.findAndRedact')}
      </Button>
      <Button onPress={() => setOpen('apply')} isDisabled={busy || pending.length === 0}>
        <Icon name="shield" />
        {t('redaction.apply')}
        <span data-testid="pending-count" className="ml-1 text-xs text-muted">
          ({pending.length})
        </span>
      </Button>
      {open === 'find' && <FindRedactDialog onClose={() => setOpen(null)} />}
      {open === 'apply' && <ApplyDialog count={pending.length} onClose={() => setOpen(null)} />}
    </>
  );
}

const matchKey = (m: TextMatch, i: number) => `${i}:${m.page}`;

function FindRedactDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const api = useAnnotationsApi()!;
  const { toast } = useToast();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [reason, setReason] = useState<RedactionReason>('pii');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());

  const found = useQuery({
    queryKey: ['redaction-find', api.documentId, api.versionNo, submitted],
    queryFn: ({ signal }) => findDocumentText(api.documentId, api.versionNo, { q: submitted }, undefined, signal),
    enabled: submitted.length >= 2,
    staleTime: 0,
    gcTime: 0,
  });
  const matches = found.data?.matches ?? [];

  const mark = useMutation({
    mutationFn: async () => {
      let boxes = 0;
      for (const [i, m] of matches.entries()) {
        if (!picked.has(matchKey(m, i))) continue;
        for (const b of m.boxes) {
          await createAnnotation(
            api.documentId,
            { type: 'redaction', geometry: { page: m.page, x: b.x, y: b.y, w: b.w, h: b.h }, payload: { reasonCode: reason } },
            { version: api.versionNo },
          );
          boxes += 1;
        }
      }
      return boxes;
    },
    onSuccess: async (boxes) => {
      await qc.invalidateQueries({ queryKey: [`/api/v1/documents/${api.documentId}/annotations`] });
      api.announce(t('redaction.marked', { count: boxes }));
      toast({ tone: 'success', title: t('redaction.marked', { count: boxes }) });
      onClose();
    },
    onError: () => void qc.invalidateQueries({ queryKey: [`/api/v1/documents/${api.documentId}/annotations`] }),
  });

  const search = (e?: FormEvent) => {
    e?.preventDefault();
    const q = text.trim();
    if (q.length < 2) return;
    setPicked(new Set());
    setSubmitted(q);
  };
  const allKeys = matches.map(matchKey);
  const toggle = (key: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <Dialog
      isOpen
      size="lg"
      title={t('redaction.findTitle')}
      onOpenChange={(open) => !open && !mark.isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={mark.isPending}>
            {t('items.cancel')}
          </Button>
          <Button variant="primary" isPending={mark.isPending} isDisabled={picked.size === 0} onPress={() => mark.mutate()}>
            {t('redaction.markSelected', { count: picked.size })}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        <form onSubmit={search} className="flex items-end gap-2" role="search" aria-label={t('redaction.findTitle')}>
          <TextField label={t('redaction.phrase')} value={text} onChange={setText} className="flex-1" autoFocus />
          <Button type="submit" isDisabled={text.trim().length < 2} isPending={found.isFetching}>
            {t('redaction.search')}
          </Button>
        </form>
        <ReasonSelect value={reason} onChange={setReason} id="find-redaction-reason" />
        <div role="status" aria-live="polite" className="text-sm" data-testid="find-status">
          {found.isFetching ? (
            <Spinner label={t('redaction.searching')} />
          ) : found.error ? (
            <span className="text-danger">{problemMessage(found.error, t)}</span>
          ) : submitted && found.data ? (
            matches.length === 0 ? (
              t('redaction.noMatches', { query: submitted })
            ) : (
              t('redaction.matchCount', { count: matches.length })
            )
          ) : null}
        </div>
        {found.data?.truncated && <Banner tone="warning" title={t('redaction.truncated')} />}
        {matches.length > 0 && (
          <>
            <div className="flex gap-2">
              <Button onPress={() => setPicked(new Set(allKeys))}>{t('redaction.selectAll')}</Button>
              <Button onPress={() => setPicked(new Set())}>{t('redaction.selectNone')}</Button>
            </div>
            <ul aria-label={t('redaction.matches')} className="m-0 p-0 list-none flex flex-col gap-1 max-h-64 overflow-auto">
              {matches.map((m, i) => {
                const key = matchKey(m, i);
                return (
                  <li key={key} className="border border-subtle rounded-control px-2 py-1">
                    <Checkbox isSelected={picked.has(key)} onChange={(on) => toggle(key, on)}>
                      <span className="font-mono">{m.text}</span>
                      <span className="text-muted"> {t('redaction.onPage', { page: m.page })}</span>
                    </Checkbox>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {mark.error && <p className="m-0 text-danger text-sm">{problemMessage(mark.error, t)}</p>}
      </div>
    </Dialog>
  );
}

function ApplyDialog({ count, onClose }: { count: number; onClose: () => void }) {
  const { t } = useTranslation();
  const api = useAnnotationsApi()!;
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const run = useMutation({
    mutationFn: () => applyRedactions(api.documentId, api.versionNo, { reason: reason.trim() }),
    onSuccess: async () => {
      api.announce(t('redaction.requested'));
      await qc.invalidateQueries({
        predicate: (q) => String(q.queryKey[0]).startsWith(`/api/v1/documents/${api.documentId}/`),
      });
      onClose();
    },
  });
  const ok = reason.trim().length > 0 && count > 0;
  return (
    <Dialog
      isOpen
      title={t('redaction.applyTitle')}
      onOpenChange={(open) => !open && !run.isPending && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close} isDisabled={run.isPending}>
            {t('items.cancel')}
          </Button>
          <Button variant="primary" isPending={run.isPending} isDisabled={!ok} onPress={() => run.mutate()}>
            {t('redaction.applyConfirm', { count })}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm" data-testid="apply-summary">
          {t('redaction.applyBody', { count })}
        </p>
        <TextAreaField
          label={t('redaction.reasonLabel')}
          description={t('redaction.reasonHint')}
          value={reason}
          onChange={setReason}
          rows={2}
          maxLength={500}
          isRequired
        />
        {run.error && <p className="m-0 text-danger text-sm">{problemMessage(run.error, t)}</p>}
      </div>
    </Dialog>
  );
}
