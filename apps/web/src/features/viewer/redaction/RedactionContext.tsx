import {
  useListDocumentRenditions,
  useListRedactions,
  type ContentVariant,
  type RedactionRun,
  type RedactionState,
  type RenditionVariant,
} from '@dms/api-client';
import { useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/** Which copy the viewer shows: the original (only with VIEW_UNREDACTED) or the latest redacted copy. */
export type Rendition = 'original' | 'redacted';

export interface RedactionApi {
  versionNo: number;
  /** The renditions list answered (or was not needed). */
  ready: boolean;
  state: RedactionState | null;
  variants: readonly RenditionVariant[];
  runs: readonly RedactionRun[];
  /** The run that is queued or running, if any. */
  activeRun: RedactionRun | null;
  /** The newest run failed and no run is open: its marks are still pending. */
  failedRun: RedactionRun | null;
  canViewUnredacted: boolean;
  selected: Rendition;
  select: (r: Rendition) => void;
  /** A caller without VIEW_UNREDACTED on a version whose first copy is not ready: every content route answers 409 REDACTION_PENDING. */
  blocked: boolean;
  /** Latest completed revision, if any. */
  revision: number | null;
  /** `?redacted=true` for the URL helpers; absent = the server default. */
  variant: ContentVariant | undefined;
  /** Distinguishes cached content (page text) and remounts the viewer when the copy on screen changes. */
  contentKey: string;
}

const Ctx = createContext<RedactionApi | null>(null);
export const useRedaction = () => useContext(Ctx);

/** What the page and text loaders need; the defaults apply outside a document page (tests, compare view). */
export function useContentView(): { variant: ContentVariant | undefined; contentKey: string } {
  const r = useContext(Ctx);
  return { variant: r?.variant, contentKey: r?.contentKey ?? 'default' };
}

const POLL_MS = 2500;

export interface RedactionProviderProps {
  documentId: string;
  versionNo: number | null;
  rights: readonly string[];
  children: ReactNode;
}

/**
 * Redaction state of the version on screen (T11.40): `GET …/renditions` (variants, state) and `GET …/versions/{n}/redactions`
 * (runs). They are refetched by the realtime stream (`document.changed` of type `redaction.*`) and, as a fallback, every 2.5 s
 * while a run is open. The copy on screen (`selected`) feeds the page, thumbnail, text and download URLs.
 */
export function RedactionProvider({ documentId, versionNo, rights, children }: RedactionProviderProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const qc = useQueryClient();
  const readable = rights.includes('readContent') && versionNo !== null;
  const n = versionNo ?? 0;
  const [choice, setChoice] = useState<Rendition | null>(null);

  const renditions = useListDocumentRenditions(
    documentId,
    { version: n },
    {
      query: {
        enabled: readable,
        staleTime: 0,
        refetchOnMount: 'always',
        refetchInterval: (q) => (q.state.data?.redaction?.activeRun ? POLL_MS : false),
      },
    },
  );
  const runsQuery = useListRedactions(documentId, n, {
    query: { enabled: readable, staleTime: 0, refetchOnMount: 'always', refetchInterval: (q) => (q.state.data?.items?.some((r) => r.status === 'requested' || r.status === 'running') ? POLL_MS : false) },
  });

  const state = renditions.data?.redaction ?? null;
  const variants = useMemo(() => renditions.data?.variants ?? [], [renditions.data]);
  const runs = useMemo(() => runsQuery.data?.items ?? [], [runsQuery.data]);
  const activeRun = runs.find((r) => r.status === 'requested' || r.status === 'running') ?? null;
  const newest = runs[0];
  const failedRun = !activeRun && newest?.status === 'failed' ? newest : null;
  const canViewUnredacted = state?.canViewUnredacted ?? rights.includes('viewUnredacted');
  const redacted = variants.find((v) => v.kind === 'redacted');
  const revision = redacted?.revision ?? state?.revision ?? null;

  // Without a choice the viewer shows the server default: the original for those who may see it, else the redacted copy.
  let selected: Rendition = choice ?? (canViewUnredacted ? 'original' : 'redacted');
  if (selected === 'redacted' && !redacted && canViewUnredacted) selected = 'original';
  if (selected === 'original' && !canViewUnredacted) selected = 'redacted';
  const variant: ContentVariant | undefined = canViewUnredacted && selected === 'redacted' ? 'redacted' : undefined;
  const blocked = !canViewUnredacted && state?.state === 'pending';
  // A new revision makes new content for the same URLs: key the caches and remount the pages.
  const contentKey = `${selected}:${selected === 'redacted' || !canViewUnredacted ? (revision ?? 0) : 0}`;

  // When a run that was open on screen completes, show its result and say so.
  const wasActive = useRef<number | null>(null);
  useEffect(() => {
    if (activeRun) {
      wasActive.current = activeRun.revision;
      return;
    }
    const done = wasActive.current;
    if (done === null) return;
    const finished = runs.find((r) => r.revision === done);
    if (!finished) return;
    wasActive.current = null;
    // The marks of a completed run are `applied` now.
    void qc.invalidateQueries({ queryKey: [`/api/v1/documents/${documentId}/annotations`] });
    if (finished.status === 'completed') {
      if (canViewUnredacted) setChoice('redacted');
      toast({ tone: 'success', title: t('redaction.doneToast', { revision: finished.revision }) });
    } else if (finished.status === 'failed') {
      toast({ tone: 'danger', title: t('redaction.failedToast') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the run list only
  }, [activeRun?.id, runs]);

  const api: RedactionApi = {
    versionNo: n,
    ready: !readable || !renditions.isPending,
    state,
    variants,
    runs,
    activeRun,
    failedRun,
    canViewUnredacted,
    selected,
    select: setChoice,
    blocked,
    revision,
    variant,
    contentKey,
  };
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}
