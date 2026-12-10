import {
  getDocumentWithEtag,
  getIngestJob,
  getIngestJobQueryKey,
  isIngestFinal,
  type Document,
  type IngestJob,
  type WithEtag,
} from '@dms/api-client';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { isProcessing } from './status';

export const POLL_MS = 1500;

export const documentQueryKey = (id: string) => ['document', id] as const;

/** `GET /documents/{id}` with its ETag; polls while the pipeline works on it. */
export function useDocument(id: string | undefined) {
  return useQuery<WithEtag<Document>>({
    queryKey: documentQueryKey(id ?? ''),
    queryFn: ({ signal }) => getDocumentWithEtag(id ?? '', signal),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && isProcessing(q.state.data.data) ? POLL_MS : false),
  });
}

/** Everything cached about one document: details, versions, activity. */
export function invalidateDocument(qc: QueryClient, id: string) {
  return Promise.all([
    qc.invalidateQueries({ queryKey: documentQueryKey(id) }),
    qc.invalidateQueries({ queryKey: [`/api/v1/documents/${id}/versions`] }),
    qc.invalidateQueries({ queryKey: [`/api/v1/documents/${id}/activity`] }),
    qc.invalidateQueries({ queryKey: ['activity', id] }),
  ]);
}

/** Children lists (grid and tree) and details of a folder. */
export function invalidateFolder(qc: QueryClient, folderId: string) {
  return Promise.all([
    qc.invalidateQueries({ queryKey: [`/api/v1/folders/${folderId}/children`] }),
    qc.invalidateQueries({ queryKey: [`/api/v1/folders/${folderId}`] }),
  ]);
}

/** Polls `GET /ingest/{id}` until the job is completed, failed or cancelled. */
export function useIngestJob(id: string | null | undefined) {
  return useQuery<IngestJob>({
    queryKey: getIngestJobQueryKey(id ?? ''),
    queryFn: ({ signal }) => getIngestJob(id ?? '', signal),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && isIngestFinal(q.state.data) ? false : POLL_MS),
  });
}
