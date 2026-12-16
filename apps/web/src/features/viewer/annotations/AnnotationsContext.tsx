import {
  createAnnotation,
  deleteAnnotation,
  etagOf,
  updateAnnotation,
  useListAnnotations,
  useListStamps,
  type Annotation,
  type AnnotationType,
  type RedactionReason,
  type Stamp,
} from '@dms/api-client';
import { useToast } from '@dms/ui';
import type { Box } from '@dms/viewer-core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../../lib/problems';
import { EditDialog, NoteDialog, RedactionDialog, type EditPatch } from './AnnotationDialogs';
import { DEFAULT_COLORS, type Tool } from './model';

/** Where a mark goes: a page and a normalised box, plus the per-line boxes and quoted text of a highlight. */
export interface Placement {
  page: number;
  box: Box;
  rects?: Box[];
  text?: string;
}

export interface AnnotationsApi {
  documentId: string;
  /** The version on screen. */
  versionNo: number;
  items: readonly Annotation[];
  isLoading: boolean;
  loadFailed: boolean;
  /** ANNOTATE on the document and the current version is on screen. */
  canAnnotate: boolean;
  /** REDACT on the document and the current version is on screen. */
  canRedact: boolean;
  /** The right is held but an older version is on screen (writes would answer VERSION_NOT_CURRENT). */
  readOnlyVersion: boolean;
  stamps: readonly Stamp[];
  tool: Tool;
  setTool: (tool: Tool) => void;
  stampId: string;
  setStampId: (id: string) => void;
  hidden: ReadonlySet<AnnotationType>;
  toggleType: (type: AnnotationType) => void;
  selectedId: string | null;
  /** Selects a mark; `reveal` also asks the viewer to scroll to it (from the Annotations tab). */
  select: (id: string | null, reveal?: boolean) => void;
  reveal: { annotation: Annotation; nonce: number } | null;
  /** Creates the mark for `tool` at `placement` (notes and redactions ask for details first). */
  place: (tool: Exclude<Tool, 'select'>, placement: Placement) => void;
  edit: (a: Annotation) => void;
  remove: (a: Annotation) => void;
  /** Moves or resizes a mark (keyboard). */
  setBox: (a: Annotation, box: Box) => void;
  announce: (message: string) => void;
}

const Ctx = createContext<AnnotationsApi | null>(null);

export const useAnnotationsApi = () => useContext(Ctx);

export interface AnnotationsProviderProps {
  documentId: string;
  /** The version on screen and the document's current one. */
  viewingVersionNo: number | null;
  currentVersionNo: number | null;
  rights: readonly string[];
  children: ReactNode;
}

type Pending =
  | { kind: 'note'; placement: Placement }
  | { kind: 'redaction'; placement: Placement }
  | { kind: 'edit'; annotation: Annotation };

/**
 * State of the annotation tools for one document view (T6.40, T6.41): the list of the viewed version's annotations
 * (`GET /documents/{id}/annotations?version=`), the active tool, which types are shown, the selected mark, and the
 * create / change / delete calls with their messages. Shared by the page overlay, the toolbar and the Annotations tab.
 */
export function AnnotationsProvider({
  documentId,
  viewingVersionNo,
  currentVersionNo,
  rights,
  children,
}: AnnotationsProviderProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const qc = useQueryClient();
  const versionNo = viewingVersionNo ?? currentVersionNo ?? 1;
  const isCurrent = viewingVersionNo === null || viewingVersionNo === currentVersionNo;
  const readable = rights.includes('readContent');
  const list = useListAnnotations(
    documentId,
    { version: versionNo },
    { query: { enabled: readable && viewingVersionNo !== null } },
  );
  const stampsQuery = useListStamps({ query: { enabled: rights.includes('annotate') } });
  const stamps = useMemo(() => stampsQuery.data?.items ?? [], [stampsQuery.data]);

  const [tool, setToolState] = useState<Tool>('select');
  const [stampId, setStampId] = useState('');
  const [hidden, setHidden] = useState<ReadonlySet<AnnotationType>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reveal, setReveal] = useState<AnnotationsApi['reveal']>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [status, setStatus] = useState('');

  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const canAnnotate = rights.includes('annotate') && isCurrent;
  const canRedact = rights.includes('redact') && isCurrent;
  const readOnlyVersion = !isCurrent && (rights.includes('annotate') || rights.includes('redact'));
  const stampChoice = stampId || stamps[0]?.id || '';

  const announce = useCallback((message: string) => setStatus(message), []);
  const refresh = useCallback(
    () => qc.invalidateQueries({ queryKey: [`/api/v1/documents/${documentId}/annotations`] }),
    [qc, documentId],
  );

  const onError = (e: unknown) =>
    toast({ tone: 'danger', title: t('annotations.failed'), description: problemMessage(e, t) });
  const created = (a: Annotation) => {
    setSelectedId(a.id);
    announce(t('annotations.created', { type: t(`annotations.types.${a.type}`), page: a.page }));
    return refresh();
  };

  const create = useMutation({
    mutationFn: (v: {
      type: AnnotationType;
      placement: Placement;
      payload?: Record<string, unknown>;
      color?: string;
    }) =>
      createAnnotation(
        documentId,
        {
          type: v.type,
          geometry: {
            page: v.placement.page,
            ...v.placement.box,
            ...(v.placement.rects?.length ? { rects: v.placement.rects } : {}),
          },
          ...(v.color ? { color: v.color } : {}),
          ...(v.payload ? { payload: v.payload as never } : {}),
        },
        { version: versionNo },
      ),
    onSuccess: async (a) => {
      setPending(null);
      await created(a);
    },
    onError: (e, v) => {
      // Notes and redactions keep their dialog open with the message; the rest toast.
      if (v.type === 'note' || v.type === 'redaction') return;
      onError(e);
    },
  });

  const update = useMutation({
    mutationFn: (v: { a: Annotation; body: Parameters<typeof updateAnnotation>[2] }) =>
      updateAnnotation(documentId, v.a.id, v.body, {
        headers: { 'If-Match': etagOf(v.a.rowVersion) },
      }),
    onSuccess: async (a) => {
      setPending(null);
      announce(t('annotations.updated', { type: t(`annotations.types.${a.type}`) }));
      await refresh();
    },
    onError: (e) => {
      onError(e);
      void refresh();
    },
  });

  const del = useMutation({
    mutationFn: (a: Annotation) => deleteAnnotation(documentId, a.id),
    onSuccess: async (_r, a) => {
      setSelectedId((id) => (id === a.id ? null : id));
      announce(t('annotations.deleted', { type: t(`annotations.types.${a.type}`), page: a.page }));
      toast({
        tone: 'success',
        title: t('annotations.deletedToast', { type: t(`annotations.types.${a.type}`) }),
      });
      await refresh();
    },
    onError: onError,
  });

  const place: AnnotationsApi['place'] = (kind, placement) => {
    create.reset();
    if (kind === 'note') return setPending({ kind: 'note', placement });
    if (kind === 'redaction') return setPending({ kind: 'redaction', placement });
    if (kind === 'stamp') {
      const s = stamps.find((x) => x.id === stampChoice);
      if (!s) return;
      return create.mutate({ type: 'stamp', placement, payload: { stampId: s.id } });
    }
    if (kind === 'rectangle')
      return create.mutate({ type: 'rectangle', placement, color: DEFAULT_COLORS.rectangle });
    create.mutate({
      type: 'highlight',
      placement,
      payload: placement.text ? { text: placement.text.slice(0, 5000) } : undefined,
    });
  };

  const api: AnnotationsApi = {
    documentId,
    versionNo,
    items,
    isLoading: list.isPending && readable,
    loadFailed: !!list.error,
    canAnnotate,
    canRedact,
    readOnlyVersion,
    stamps,
    tool:
      tool === 'redaction' && !canRedact
        ? 'select'
        : tool !== 'select' && !canAnnotate
          ? 'select'
          : tool,
    setTool: (next) => {
      setToolState(next);
      if (next !== 'select') setSelectedId(null);
      announce(t('annotations.toolActive', { tool: t(`annotations.tools.${next}`) }));
    },
    stampId: stampChoice,
    setStampId,
    hidden,
    toggleType: (type) =>
      setHidden((prev) => {
        const next = new Set(prev);
        if (next.has(type)) next.delete(type);
        else next.add(type);
        announce(
          t(next.has(type) ? 'annotations.hiddenAnnounce' : 'annotations.shownAnnounce', {
            types: t(`annotations.typesPlural.${type}`),
          }),
        );
        return next;
      }),
    selectedId,
    select: (id, doReveal) => {
      setSelectedId(id);
      const a = id ? items.find((x) => x.id === id) : undefined;
      if (a && doReveal) {
        setReveal((r) => ({ annotation: a, nonce: (r?.nonce ?? 0) + 1 }));
        announce(
          t('annotations.selected', { type: t(`annotations.types.${a.type}`), page: a.page }),
        );
      }
    },
    reveal,
    place,
    edit: (a) => {
      update.reset();
      setPending({ kind: 'edit', annotation: a });
    },
    remove: (a) => del.mutate(a),
    setBox: (a, box) =>
      update.mutate({ a, body: { geometry: { ...a.geometry, ...box, rects: undefined } } }),
    announce,
  };

  const errorText = (m: { error: unknown }) => (m.error ? problemMessage(m.error, t) : null);
  const submitEdit = (a: Annotation, patch: EditPatch) =>
    update.mutate({
      a,
      body: {
        ...(patch.payload ? { payload: patch.payload as never } : {}),
        ...('color' in patch ? { color: patch.color } : {}),
      },
    });

  return (
    <Ctx.Provider value={api}>
      {children}
      <div role="status" aria-live="polite" className="sr-only" data-testid="annotation-status">
        {status}
      </div>
      {pending?.kind === 'note' && (
        <NoteDialog
          isPending={create.isPending}
          error={errorText(create)}
          onClose={() => setPending(null)}
          onSubmit={(text) =>
            create.mutate({
              type: 'note',
              placement: pending.placement,
              payload: { text },
              color: DEFAULT_COLORS.note,
            })
          }
        />
      )}
      {pending?.kind === 'redaction' && (
        <RedactionDialog
          isPending={create.isPending}
          error={errorText(create)}
          onClose={() => setPending(null)}
          onSubmit={(reasonCode: RedactionReason, comment: string) =>
            create.mutate({
              type: 'redaction',
              placement: pending.placement,
              payload: { reasonCode, ...(comment ? { comment } : {}) },
            })
          }
        />
      )}
      {pending?.kind === 'edit' && (
        <EditDialog
          annotation={pending.annotation}
          stamps={stamps}
          isPending={update.isPending}
          error={errorText(update)}
          onClose={() => setPending(null)}
          onSubmit={(patch) => submitEdit(pending.annotation, patch)}
        />
      )}
    </Ctx.Provider>
  );
}
