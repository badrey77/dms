import {
  captureReviewValue,
  claimReviewItem,
  isApiError,
  loadTemplate,
  reclassifyReviewItem,
  rejectReviewItem,
  releaseReviewItem,
  saveReviewDraft,
  submitReviewItem,
  templateQueryKey,
  toFormValue,
  toFormValues,
  toWireValues,
  type ExtractedValue,
  type FormTemplate,
  type FormValues,
  type ReviewItem,
  type ReviewReason,
  type ValueBox,
} from '@dms/api-client';
import {
  AlertDialog,
  Banner,
  Button,
  Dialog,
  DynamicFieldInput,
  Icon,
  Link,
  Option,
  Select,
  Spinner,
  StatusPill,
  TextAreaField,
  toDraft,
  useDynamicForm,
  useToast,
  cx,
  type DraftValue,
  type DynamicFormState,
} from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage, NotFoundPage } from '../errors/ErrorPages';
import { serverFieldErrors, useFormMessages, useTemplates } from '../metadata/queries';
import { documentHref } from '../viewer/paths';
import { usePageText } from '../viewer/text';
import { ReviewPageView, type CaptureRect, type FieldBox } from './ReviewPageView';
import { firstProblemField, invalidateReview, isLeaseLost, isReviewClosed, reasonText, setReviewItem, useReviewItem } from './queries';
import { intlLocale } from '../../app/i18n';

const RENEW_MS = 4 * 60_000;
const AUTOSAVE_MS = 800;
const DEFAULT_THRESHOLD = 0.8;
const inputId = (key: string) => `rv-${key}`;

type Lease = 'pending' | 'mine' | 'other' | 'closed' | 'error';

/** Review workbench S15 (T9.41, T9.42): route component. */
export function ReviewWorkbenchPage() {
  const { itemId = '' } = useParams();
  const { t } = useTranslation();
  const access = useAccess();
  const item = useReviewItem(itemId);
  if (!access.isLoading && !access.can('review.process')) return <ForbiddenPage />;
  if (item.isPending) return <Spinner label={t('app.loading')} />;
  if (item.error) {
    if (isApiError(item.error) && item.error.status === 404) return <NotFoundPage />;
    return <Banner tone="danger">{problemMessage(item.error, t)}</Banner>;
  }
  return <Workbench key={item.data.id} item={item.data} />;
}

/* ------------------------------------------------------------------ confidence */

function Confidence({ value, threshold, edited, missing }: { value: number | null; threshold: number; edited: boolean; missing: boolean }) {
  const { t } = useTranslation();
  if (edited) {
    return (
      <StatusPill tone="neutral" icon="pencil" className="normal-case">
        {t('review.confidence.edited')}
      </StatusPill>
    );
  }
  if (value === null) {
    return missing ? (
      <StatusPill tone="warning" icon="alert" className="normal-case">
        {t('review.confidence.missing')}
      </StatusPill>
    ) : null;
  }
  const pct = Math.round(value * 100);
  const low = value < threshold;
  return (
    <StatusPill tone={low ? 'danger' : 'success'} icon={low ? 'alert' : 'check'} className="normal-case">
      {t(low ? 'review.confidence.low' : 'review.confidence.ok', { percent: pct })}
    </StatusPill>
  );
}

/* ------------------------------------------------------------------ keyboard alternative to clicking the page */

function PageWordsDialog({ documentId, versionNo, page, onPick, onClose }: { documentId: string; versionNo: number; page: number; onPick: (rect: CaptureRect) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const text = usePageText(documentId, versionNo, page, true);
  const words = useMemo(() => text.data?.words ?? [], [text.data]);
  const [picked, setPicked] = useState<number[]>([]);
  const apply = () => {
    const chosen = picked.map((i) => words[i]!).filter(Boolean);
    if (chosen.length === 0) return;
    const x0 = Math.min(...chosen.map((w) => w.x));
    const y0 = Math.min(...chosen.map((w) => w.y));
    const x1 = Math.max(...chosen.map((w) => w.x + w.w));
    const y1 = Math.max(...chosen.map((w) => w.y + w.h));
    // The rectangle around the chosen words (the server returns the words whose centre is inside, in reading order). A point would
    // capture the whole phrase under it, not just the word picked.
    onPick({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    onClose();
  };
  return (
    <Dialog
      title={t('review.words.title')}
      isOpen
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close}>{t('review.cancel')}</Button>
          <Button variant="primary" isDisabled={picked.length === 0} onPress={apply}>
            {t('review.words.apply', { count: picked.length })}
          </Button>
        </>
      )}
    >
      <p className="m-0 mb-3 text-sm text-muted">{t('review.words.help')}</p>
      {text.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : words.length === 0 ? (
        <p className="m-0 text-muted">{t('review.words.none')}</p>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-wrap gap-2" aria-label={t('review.words.title')}>
          {words.map((w, i) => (
            <li key={i}>
              <Button
                aria-pressed={picked.includes(i)}
                className={cx(picked.includes(i) && 'bg-selected border-ink')}
                onPress={() => setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i].sort((a, b) => a - b)))}
              >
                <bdi dir="auto">{w.t}</bdi>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ workbench shell: claim, lease, template, reject */

function Workbench({ item }: { item: ReviewItem }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [lease, setLease] = useState<Lease>(
    item.status === 'resolved' || item.status === 'rejected' ? 'closed' : item.status === 'claimed' && !item.claimedByMe ? 'other' : 'pending',
  );
  const leaseRef = useRef(lease);
  leaseRef.current = lease;
  const done = useRef(false);
  const [templateId, setTemplateId] = useState<string | null>(item.draft?.templateId ?? item.templateId ?? null);
  const [formKey, setFormKey] = useState(0);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [confirmReclassify, setConfirmReclassify] = useState(false);
  const [pickTemplate, setPickTemplate] = useState<string | null>(null);
  const time = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: 'short' }), [i18n.language]);
  const submitRef = useRef<() => void>(() => undefined);

  const claim = useMutation({
    mutationFn: () => claimReviewItem(item.id),
    onSuccess: (it) => {
      setReviewItem(qc, it);
      setLease('mine');
    },
    onError: (e) => setLease(isLeaseLost(e) ? 'other' : isReviewClosed(e) ? 'closed' : 'error'),
  });

  // Claim on open, renew the lease while the page is open, let go when leaving without finishing.
  useEffect(() => {
    if (lease === 'pending') claim.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (lease !== 'mine') return undefined;
    const h = setInterval(() => claim.mutate(), RENEW_MS);
    return () => clearInterval(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lease]);
  useEffect(
    () => () => {
      if (leaseRef.current === 'mine' && !done.current) {
        void releaseReviewItem(item.id)
          .catch(() => undefined)
          .then(() => invalidateReview(qc));
      }
    },
    [item.id, qc],
  );
  // Someone else took the item (stream refresh) or it was closed meanwhile.
  useEffect(() => {
    if (lease !== 'mine') return;
    if (item.status === 'claimed' && !item.claimedByMe) setLease('other');
    else if (item.status === 'resolved' || item.status === 'rejected') setLease('closed');
  }, [item.status, item.claimedByMe, lease]);

  const lost = useCallback((e: unknown) => {
    if (isLeaseLost(e)) setLease('other');
    else if (isReviewClosed(e)) setLease('closed');
  }, []);

  const tpl = useQuery({
    queryKey: templateQueryKey(templateId ?? ''),
    queryFn: ({ signal }) => loadTemplate(templateId!, signal),
    enabled: !!templateId,
  });
  const templates = useTemplates();
  const readOnly = lease !== 'mine';

  const reclassify = useMutation({
    mutationFn: (id: string) => reclassifyReviewItem(item.id, { templateId: id }),
    onSuccess: (it) => {
      setReviewItem(qc, it);
      setTemplateId(it.templateId ?? null);
      setFormKey((k) => k + 1);
      toast({ tone: 'success', title: t('review.reclassified') });
      void invalidateReview(qc);
    },
    onError: (e) => {
      lost(e);
      toast({ tone: 'danger', title: t('review.reclassifyFailed'), description: problemMessage(e, t) });
    },
  });

  const reject = useMutation({
    mutationFn: (reason: string) => rejectReviewItem(item.id, { reason }),
    onSuccess: () => {
      done.current = true;
      toast({ tone: 'success', title: t('review.rejected', { name: item.documentName }) });
      void invalidateReview(qc);
      void navigate('/review');
    },
    onError: (e) => {
      lost(e);
      toast({ tone: 'danger', title: t('review.rejectFailed'), description: problemMessage(e, t) });
    },
  });

  // Ctrl+Enter submits from anywhere on the page (also when focus fell back to the body after a dialog closed).
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !(e.target as HTMLElement | null)?.closest?.('[role="dialog"],[role="alertdialog"]')) {
        // Capture phase and stopped: a focused button must not also be pressed by this Enter.
        e.preventDefault();
        e.stopPropagation();
        submitRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const leaseText =
    lease === 'mine'
      ? t('review.leaseMine', { time: item.leaseUntil ? time.format(new Date(item.leaseUntil)) : '' })
      : lease === 'pending'
        ? t('review.leasePending')
        : '';
  const templateItems = (templates.data?.items ?? []).map((x) => ({ id: x.id, label: x.name }));

  return (
    <div className="flex flex-col gap-3" data-testid="review-workbench">
      <PageHeader
        title={item.documentName}
        documentTitle={t('review.workbenchTitle', { name: item.documentName })}
        before={
          <Link href="/review" className="text-sm w-fit">
            <Icon name="arrow-left" size={14} /> {t('review.backToQueue')}
          </Link>
        }
        actions={
          <Link href={documentHref(item.documentId)} target="_blank" rel="noreferrer" className="text-sm">
            {t('review.openDocument')}
          </Link>
        }
      />

      {lease === 'other' && (
        <Banner tone="warning" role="alert" title={t('review.lostTitle')} actions={<Button onPress={() => void navigate('/review')}>{t('review.backToQueue')}</Button>}>
          {item.claimedBy && !item.claimedByMe
            ? t('review.lostBy', { name: item.claimedBy.displayName ?? t('review.someone'), time: item.leaseUntil ? time.format(new Date(item.leaseUntil)) : '' })
            : t('review.lostBody')}
        </Banner>
      )}
      {lease === 'closed' && (
        <Banner tone="info" role="status" actions={<Button onPress={() => void navigate('/review')}>{t('review.backToQueue')}</Button>}>
          {t(item.status === 'rejected' ? 'review.closedRejected' : 'review.closedResolved')}
        </Banner>
      )}
      {lease === 'error' && <Banner tone="danger">{problemMessage(claim.error, t)}</Banner>}

      <section aria-label={t('review.templateSection')} className="flex flex-wrap items-end gap-2 bg-surface border border-subtle rounded-card p-3">
        <Select label={t('review.template')} selectedKey={pickTemplate ?? templateId ?? undefined} onSelectionChange={(k) => setPickTemplate(String(k))} items={templateItems} isDisabled={readOnly}>
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>
        <Button isDisabled={readOnly || !pickTemplate || pickTemplate === templateId} isPending={reclassify.isPending} onPress={() => setConfirmReclassify(true)}>
          <Icon name="restore" />
          {t('review.reextract')}
        </Button>
        <span className="text-sm text-muted ms-auto" aria-live="polite" data-testid="review-lease">
          {leaseText}
        </span>
      </section>

      {!templateId ? (
        <Banner tone="warning">{t('review.noTemplateYet')}</Banner>
      ) : tpl.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : tpl.error ? (
        <Banner tone="danger">{problemMessage(tpl.error, t)}</Banner>
      ) : (
        <WorkbenchBody
          key={`${templateId}:${formKey}`}
          item={item}
          template={tpl.data.data}
          readOnly={readOnly}
          lost={lost}
          onSubmitted={() => {
            done.current = true;
            setLease('closed');
            void invalidateReview(qc);
            void navigate('/review');
          }}
          registerSubmit={(fn) => {
            submitRef.current = fn;
          }}
          onReject={() => setRejectOpen(true)}
        />
      )}

      {rejectOpen && <RejectDialog pending={reject.isPending} onClose={() => setRejectOpen(false)} onConfirm={(r) => reject.mutate(r)} />}
      <AlertDialog
        title={t('review.reextractTitle')}
        isOpen={confirmReclassify}
        onOpenChange={setConfirmReclassify}
        confirmLabel={t('review.reextract')}
        cancelLabel={t('review.cancel')}
        onConfirm={() => pickTemplate && reclassify.mutate(pickTemplate)}
      >
        <p className="m-0">{t('review.reextractBody')}</p>
      </AlertDialog>
    </div>
  );
}

function RejectDialog({ onClose, onConfirm, pending }: { onClose: () => void; onConfirm: (reason: string) => void; pending: boolean }) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  return (
    <Dialog
      title={t('review.rejectTitle')}
      isOpen
      onOpenChange={(o) => !o && onClose()}
      actions={(close) => (
        <>
          <Button onPress={close}>{t('review.cancel')}</Button>
          <Button variant="danger" isDisabled={!reason.trim()} isPending={pending} onPress={() => onConfirm(reason.trim())}>
            {t('review.rejectConfirm')}
          </Button>
        </>
      )}
    >
      <p className="m-0 mb-3 text-sm text-fg">{t('review.rejectBody')}</p>
      <TextAreaField label={t('review.rejectReason')} value={reason} onChange={setReason} isRequired />
    </Dialog>
  );
}

/* ------------------------------------------------------------------ fields + page */

interface BodyProps {
  item: ReviewItem;
  template: FormTemplate;
  readOnly: boolean;
  lost: (e: unknown) => void;
  onSubmitted: () => void;
  registerSubmit: (fn: () => void) => void;
  onReject: () => void;
}

const wireOf = (v: ExtractedValue | undefined) => (v ? v.value : null);

function WorkbenchBody({ item, template, readOnly, lost, onSubmitted, registerSubmit, onReject }: BodyProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const messages = useFormMessages();
  const fields = useMemo(() => template.fields.filter((f) => !f.retired), [template.fields]);
  const labelOf = useCallback((key: string) => fields.find((f) => f.key === key)?.label ?? key, [fields]);

  // Draft over proposal, one value per field (read once: the form remounts after a re-extraction).
  const sources = useMemo(() => {
    const out: Record<string, ExtractedValue | undefined> = {};
    for (const f of fields) out[f.key] = item.draft?.values?.[f.key] ?? item.proposed[f.key];
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields]);
  const initial = useMemo(() => toFormValues(fields, Object.fromEntries(fields.map((f) => [f.key, wireOf(sources[f.key]) as never])), []) as never, [fields, sources]);
  const form = useDynamicForm({ fields, initialValues: initial, messages });
  const [boxes, setBoxes] = useState<Record<string, ValueBox | null>>(() => Object.fromEntries(fields.map((f) => [f.key, sources[f.key]?.bbox ?? null])));
  const [edited, setEdited] = useState<Record<string, boolean>>(() => Object.fromEntries(fields.map((f) => [f.key, sources[f.key]?.source === 'review'])));
  const initialFocus = useMemo(() => {
    const k = firstProblemField(item.reasons);
    return k && fields.some((f) => f.key === k) ? k : (fields.find((f) => !sources[f.key])?.key ?? fields[0]?.key ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [activeKey, setActiveKey] = useState<string | null>(initialFocus);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [zoom, setZoom] = useState(() => (initialFocus && sources[initialFocus]?.bbox ? 1.5 : 1));
  const [page, setPage] = useState(() => (initialFocus ? (sources[initialFocus]?.bbox?.page ?? 1) : 1));
  const [scroll, setScroll] = useState({ signal: 1, box: (initialFocus ? sources[initialFocus]?.bbox : null) ?? null });
  const [wordsOpen, setWordsOpen] = useState(false);
  const [other, setOther] = useState<string[]>([]);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const pageCount = item.pageCount ?? 1;

  const thresholdOf = (key: string) => item.reasons.find((r) => r.field === key && r.threshold !== undefined)?.threshold ?? DEFAULT_THRESHOLD;
  const reasonsOf = (key: string): ReviewReason[] => item.reasons.filter((r) => r.field === key);

  // Focus the first problem field (the page is already scrolled and zoomed to its box).
  useEffect(() => {
    if (readOnly || !initialFocus) return;
    document.getElementById(inputId(initialFocus))?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly]);

  const focusField = (key: string) => {
    setActiveKey(key);
    document.getElementById(inputId(key))?.focus();
    const b = boxes[key];
    if (b) {
      setPage(b.page);
      setScroll((s) => ({ signal: s.signal + 1, box: b }));
    }
  };

  const payload = (state: DynamicFormState) => {
    const wire = toWireValues(state.toWire() as unknown as FormValues);
    return Object.fromEntries(fields.map((f) => [f.key, { value: wire[f.key] ?? null, ...(boxes[f.key] ? { bbox: boxes[f.key] } : {}) }]));
  };

  // Autosave the draft (debounced); nothing on the first render or when nothing changed.
  const first = useRef(true);
  const lastPayload = useRef('');
  useEffect(() => {
    if (first.current) {
      first.current = false;
      lastPayload.current = JSON.stringify(payload(form));
      return undefined;
    }
    if (readOnly) return undefined;
    const body = JSON.stringify(payload(form));
    if (body === lastPayload.current) return undefined;
    const h = setTimeout(() => {
      lastPayload.current = body;
      setSaved('saving');
      saveReviewDraft(item.id, { templateId: template.id, values: JSON.parse(body) as never })
        .then(() => setSaved('saved'))
        .catch((e: unknown) => {
          setSaved('error');
          lost(e);
        });
    }, AUTOSAVE_MS);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.values, boxes, readOnly]);

  const submit = useMutation({
    mutationFn: () => submitReviewItem(item.id, { templateId: template.id, values: payload(form) as never }),
    onSuccess: () => {
      toast({ tone: 'success', title: t('review.submitted', { name: item.documentName }) });
      onSubmitted();
    },
    onError: (e) => {
      lost(e);
      const { byField, other: rest } = serverFieldErrors(e, fields.map((f) => f.key));
      if (Object.keys(byField).length) form.setServerErrors(byField);
      setOther(Object.keys(byField).length || rest.length ? rest : [problemMessage(e, t)]);
    },
  });

  const doSubmit = () => {
    if (readOnly || submit.isPending) return;
    setOther([]);
    const errors = form.validate();
    const firstError = fields.find((f) => errors[f.key]);
    if (firstError) {
      focusField(firstError.key);
      return;
    }
    submit.mutate();
  };
  const submitFn = useRef(doSubmit);
  submitFn.current = doSubmit;
  useEffect(() => {
    registerSubmit(() => submitFn.current());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const capture = useMutation({
    mutationFn: ({ key, rect }: { key: string; rect: CaptureRect }) => captureReviewValue(item.id, { fieldKey: key, page, ...rect }),
    onSuccess: (res, { key }) => {
      const field = fields.find((f) => f.key === key);
      if (!res.captured || !field) {
        toast({ tone: 'warning', title: t('review.captureNothing') });
        return;
      }
      form.setValue(key, toDraft(field, toFormValue(field.type, res.captured.value) as never) as DraftValue);
      setBoxes((b) => ({ ...b, [key]: res.captured?.bbox ?? null }));
      setEdited((e) => ({ ...e, [key]: true }));
      toast({ tone: 'success', title: t('review.captured', { field: field.label }) });
      const bb = res.captured.bbox;
      if (bb) setScroll((s) => ({ signal: s.signal + 1, box: bb }));
    },
    onError: (e) => {
      lost(e);
      toast({ tone: 'danger', title: t('review.captureFailed'), description: problemMessage(e, t) });
    },
  });
  const onCapture = (rect: CaptureRect) => {
    if (readOnly) return;
    if (!activeKey) {
      toast({ tone: 'warning', title: t('review.captureNoField') });
      return;
    }
    capture.mutate({ key: activeKey, rect });
  };

  const fieldBoxes: FieldBox[] = fields.flatMap((f) => {
    const b = boxes[f.key];
    if (!b || b.page !== page) return [];
    const src = sources[f.key];
    const low = !edited[f.key] && !!src && src.confidence < thresholdOf(f.key);
    const v = form.values[f.key];
    const shown = typeof v === 'string' ? v : v && typeof v === 'object' && 'amount' in v ? String(v.amount) : '';
    return [{ key: f.key, label: f.label, text: `${f.label}: ${shown}`.trim(), box: b, tone: edited[f.key] ? 'edited' : low ? 'low' : 'ok' }];
  });

  const savedText = { idle: '', saving: t('review.saving'), saved: t('review.draftSaved'), error: t('review.draftFailed') }[saved];
  const errorCount = Object.keys(form.errors).length;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)] items-start">
      <section aria-label={t('review.pageSection')} className="flex flex-col gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label={t('review.pageTools')}>
          <Button aria-label={t('review.zoomOut')} isDisabled={zoom <= 0.6} onPress={() => setZoom((z) => Math.max(0.6, +(z - 0.25).toFixed(2)))}>
            <Icon name="zoom-out" />
          </Button>
          <span className="text-sm tabular-nums w-12 text-center" aria-live="polite">
            {Math.round(zoom * 100)}%
          </span>
          <Button aria-label={t('review.zoomIn')} isDisabled={zoom >= 3} onPress={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}>
            <Icon name="zoom-in" />
          </Button>
          {pageCount > 1 && (
            <>
              <Button aria-label={t('review.prevPage')} isDisabled={page <= 1} onPress={() => setPage((p) => p - 1)}>
                <Icon name="chevron-left" />
              </Button>
              <span className="text-sm">{t('review.pageOf', { page, count: pageCount })}</span>
              <Button aria-label={t('review.nextPage')} isDisabled={page >= pageCount} onPress={() => setPage((p) => p + 1)}>
                <Icon name="chevron-right" />
              </Button>
            </>
          )}
          <Button isDisabled={readOnly} onPress={() => setWordsOpen(true)}>
            {t('review.words.open')}
          </Button>
        </div>
        <p className="m-0 text-xs text-muted" id="review-capture-help">
          {activeKey ? t('review.captureHelp', { field: labelOf(activeKey) }) : t('review.captureNoField')}
        </p>
        <ReviewPageView
          documentId={item.documentId}
          versionNo={item.versionNo}
          page={page}
          zoom={zoom}
          boxes={fieldBoxes}
          activeKey={hoverKey ?? activeKey}
          scrollSignal={scroll.signal}
          scrollTo={scroll.box}
          disabled={readOnly}
          onBoxFocus={focusField}
          onBoxHover={setHoverKey}
          onCapture={onCapture}
          label={t('review.pageImage', { page, name: item.documentName })}
        />
      </section>

      <section aria-label={t('review.fieldsSection')} className="flex flex-col gap-3 min-w-0">
        {item.reasons.length > 0 && (
          <Banner tone="warning" title={t('review.reasonsTitle')} role="status">
            <ul className="m-0 ps-4" data-testid="review-reasons">
              {item.reasons.map((r, i) => (
                <li key={i}>
                  <bdi>{reasonText(r, t, labelOf)}</bdi>
                </li>
              ))}
            </ul>
          </Banner>
        )}
        {(other.length > 0 || errorCount > 0) && (
          <Banner tone="danger" role="alert" title={form.messages.summary(errorCount || other.length)}>
            <ul className="m-0 ps-4">
              {fields
                .filter((f) => form.errors[f.key])
                .map((f) => (
                  <li key={f.key}>{form.errors[f.key]}</li>
                ))}
              {other.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          </Banner>
        )}
        <form
          className="flex flex-col gap-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            doSubmit();
          }}
          aria-label={t('review.fieldsSection')}
        >
          {fields.map((f) => {
            const src = sources[f.key];
            const rs = reasonsOf(f.key);
            const active = (hoverKey ?? activeKey) === f.key;
            return (
              <div
                key={f.key}
                data-testid={`review-field-${f.key}`}
                data-active={active ? 'true' : undefined}
                className={cx('flex flex-col gap-1 rounded-card border p-2 bg-surface', active ? 'border-ink' : rs.length ? 'border-warning' : 'border-subtle')}
                onMouseEnter={() => setHoverKey(f.key)}
                onMouseLeave={() => setHoverKey(null)}
                onFocusCapture={() => {
                  setActiveKey(f.key);
                  const b = boxes[f.key];
                  if (b) {
                    setPage(b.page);
                    setScroll((s) => ({ signal: s.signal + 1, box: b }));
                  }
                }}
              >
                <div dir="auto" className={readOnly ? 'opacity-70' : ''}>
                  <DynamicFieldInput
                    field={f}
                    value={form.values[f.key] ?? null}
                    error={form.errors[f.key]}
                    inputId={inputId(f.key)}
                    messages={form.messages}
                    onChange={(v) => {
                      if (readOnly) return;
                      form.setValue(f.key, v);
                      setEdited((e) => ({ ...e, [f.key]: true }));
                    }}
                    onBlur={() => form.touch(f.key)}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Confidence value={src ? src.confidence : null} threshold={thresholdOf(f.key)} edited={!!edited[f.key]} missing={rs.some((r) => r.code === 'REQUIRED_MISSING')} />
                  {rs.map((r, i) => (
                    <span key={i} className="text-xs text-fg">
                      <bdi>{reasonText(r, t, labelOf)}</bdi>
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2 sticky bottom-0 bg-canvas py-2">
            <Button type="submit" variant="primary" isDisabled={readOnly} isPending={submit.isPending}>
              <Icon name="check" />
              {t('review.submit')}
            </Button>
            <Button isDisabled={readOnly} onPress={onReject} variant="danger">
              {t('review.reject')}
            </Button>
            <span className="text-xs text-muted">{t('review.submitHint')}</span>
            <span className="text-xs text-muted ms-auto" aria-live="polite" data-testid="review-draft-status">
              {savedText}
            </span>
          </div>
        </form>
        <p className="m-0 text-xs text-muted">{t('review.pageOpsGap')}</p>
      </section>

      {wordsOpen && <PageWordsDialog documentId={item.documentId} versionNo={item.versionNo ?? 0} page={page} onClose={() => setWordsOpen(false)} onPick={onCapture} />}
    </div>
  );
}
