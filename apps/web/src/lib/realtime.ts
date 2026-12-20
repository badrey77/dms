import { REALTIME_STREAM_URL, getGetPipelineStatsQueryKey, getIngestJobQueryKey, type IngestJob } from '@dms/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { invalidateNotifications } from '../features/notifications/queries';
import { invalidateReview } from '../features/review/queries';
import { invalidateTasks, invalidateWorkflowsOf } from '../features/tasks/queries';
import { invalidateDocument, invalidateFolder } from '../features/documents/queries';

/** `review.updated {reviewItemId, documentId, kind, status}` (docs/planning/phase9-interfaces.md �4): refreshes the review queue, the badge and an open item. */

/** `GET /me/stream` messages (docs/planning/phase8-interfaces.md §8). Ids only: the client re-reads what changed. */
interface IngestUpdated {
  jobId: string;
  kind: 'stage_changed' | 'completed' | 'failed';
  stage: IngestJob['stage'];
  status: string | null;
  documentId: string | null;
}
interface DocumentChanged {
  documentId: string;
  folderIds: string[];
  type: string;
}
interface FolderChanged {
  folderId: string;
  parentIds: string[];
  type: string;
}

type Listener = (e: MessageEvent<string>) => void;
export interface EventSourceLike {
  addEventListener(type: string, listener: Listener): void;
  close(): void;
  onopen: ((e: Event) => void) | null;
  onerror: ((e: Event) => void) | null;
}
export type EventSourceFactory = (url: string) => EventSourceLike;

export interface RealtimeOptions {
  url?: string;
  createSource?: EventSourceFactory;
  /** Errors in a row (no `open` between) before the stream is given up for polling. */
  maxErrors?: number;
  /** Polling fallback: invalidate the active queries this often. */
  pollMs?: number;
  /** While polling, try the stream again this often. */
  retryStreamMs?: number;
}

const parse = <T>(e: MessageEvent<string>): T | null => {
  try {
    return JSON.parse(e.data) as T;
  } catch {
    return null;
  }
};

/**
 * One `EventSource` per tab (T8.41). `ingest.updated` refreshes the job and "My imports"/the pipeline monitor, `document.changed` the
 * document and the folders it sits in, `folder.changed` the folder and its parents, `resync` everything on screen. After repeated errors
 * (proxy without SSE, blocked stream) it falls back to polling the active queries and tries the stream again from time to time.
 * Returns a stop function.
 */
export function startRealtime(qc: QueryClient, opts: RealtimeOptions = {}): () => void {
  const { url = REALTIME_STREAM_URL, maxErrors = 3, pollMs = 15_000, retryStreamMs = 60_000 } = opts;
  const create: EventSourceFactory = opts.createSource ?? ((u) => new EventSource(u, { withCredentials: true }));
  let source: EventSourceLike | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let errors = 0;
  let stopped = false;

  const refreshActive = () => void qc.invalidateQueries({ refetchType: 'active' });

  const onIngest: Listener = (e) => {
    const m = parse<IngestUpdated>(e);
    if (!m) return;
    void qc.invalidateQueries({ queryKey: getIngestJobQueryKey(m.jobId) });
    void qc.invalidateQueries({ queryKey: ['/api/v1/ingest', 'mine'] });
    void qc.invalidateQueries({ queryKey: ['/api/v1/admin/jobs'] });
    void qc.invalidateQueries({ queryKey: getGetPipelineStatsQueryKey() });
    if (m.documentId) void invalidateDocument(qc, m.documentId);
  };
  // T10.40: a bulk import changed (status or counts): the batch, its rows and the lists refetch.
  const onBatch: Listener = () => void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/api/v1/ingest/batches') });
  const onReview: Listener = () => void invalidateReview(qc);
  // Phase 12: `task.updated {taskId, documentId, kind, status}` re-reads the lists, the nav counts, an open task and the document's Workflow tab.
  const onTask: Listener = (e) => {
    void invalidateTasks(qc);
    const m = parse<{ documentId?: string }>(e);
    if (m?.documentId) void invalidateWorkflowsOf(qc, m.documentId);
  };
  // Phase 13: `notification.created {notificationId}` refetches the bell and the notifications page.
  const onNotification: Listener = () => void invalidateNotifications(qc);
  const onDocument: Listener = (e) => {
    const m = parse<DocumentChanged>(e);
    if (!m) return;
    void invalidateDocument(qc, m.documentId);
    // Phase 12: `workflow.started|completed|cancelled` change the Workflow tab and the status.
    if (m.type.startsWith('workflow.')) void invalidateWorkflowsOf(qc, m.documentId);
    // Phase 11: `redaction.requested|started|applied|failed` change the renditions, the runs and the marks' status.
    if (m.type.startsWith('redaction.')) {
      void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith(`/api/v1/documents/${m.documentId}/`) });
    }
    for (const id of new Set(m.folderIds)) void invalidateFolder(qc, id);
  };
  const onFolder: Listener = (e) => {
    const m = parse<FolderChanged>(e);
    if (!m) return;
    for (const id of new Set([m.folderId, ...m.parentIds])) void invalidateFolder(qc, id);
  };

  const connect = () => {
    if (stopped) return;
    const es = create(url);
    source = es;
    es.addEventListener('ingest.updated', onIngest);
    es.addEventListener('batch.updated', onBatch);
    es.addEventListener('review.updated', onReview);
    es.addEventListener('task.updated', onTask);
    es.addEventListener('notification.created', onNotification);
    es.addEventListener('document.changed', onDocument);
    es.addEventListener('folder.changed', onFolder);
    es.addEventListener('resync', refreshActive);
    es.onopen = () => {
      errors = 0;
      if (poll) clearInterval(poll);
      poll = null;
    };
    es.onerror = () => {
      errors += 1;
      if (errors < maxErrors || stopped) return; // EventSource reconnects by itself
      es.close();
      source = null;
      if (!poll) poll = setInterval(refreshActive, pollMs);
      retry = setTimeout(() => {
        errors = 0;
        connect();
      }, retryStreamMs);
    };
  };
  connect();

  return () => {
    stopped = true;
    source?.close();
    if (poll) clearInterval(poll);
    if (retry) clearTimeout(retry);
  };
}
