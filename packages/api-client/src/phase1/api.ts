/**
 * Hand-written client for the upload/ingest flow (Idempotency-Key headers, XHR progress on presigned PUTs,
 * multipart) and content URLs, plus ETag-aware reads (the generated fetchers return bodies only). Bodies use the
 * generated model. Every assumption here is listed in
 * docs/planning/phase1-interfaces.md under "UI assumptions".
 */
import type {
  CompleteUploadRequest,
  CreateIngestRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  Document,
  FolderWithAncestors,
  IngestJob,
  Upload,
} from '../generated/model';
import { apiFetch, apiFetchWithHeaders } from '../http/fetcher';
import type { PagePreset, PresignedRequest } from './types';

/** A fresh Idempotency-Key (UUID). `crypto.randomUUID` needs a secure context; *.localhost is one. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  hex[12] = '4';
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

/* ------------------------------------------------------------------ ETag-aware reads */

export interface WithEtag<T> {
  data: T;
  /** Weak ETag `W/"<row_version>"` from the response, or null when the server sent none. */
  etag: string | null;
}

/** `GET /documents/{id}` keeping the `ETag` header (for If-Match on rename and check-in). */
export async function getDocumentWithEtag(id: string, signal?: AbortSignal): Promise<WithEtag<Document>> {
  const { data, headers } = await apiFetchWithHeaders<Document>({ url: `/api/v1/documents/${id}`, method: 'GET', signal });
  return { data, etag: headers.get('ETag') };
}

/** `GET /folders/{id}` keeping the `ETag` header (for If-Match on rename). */
export async function getFolderWithEtag(id: string, signal?: AbortSignal): Promise<WithEtag<FolderWithAncestors>> {
  const { data, headers } = await apiFetchWithHeaders<FolderWithAncestors>({ url: `/api/v1/folders/${id}`, method: 'GET', signal });
  return { data, etag: headers.get('ETag') };
}

/* ------------------------------------------------------------------ uploads (T1.21) */

/** `POST /uploads` (Idempotency-Key) → upload id + presigned target. */
export function createUpload(body: CreateUploadRequest, idempotencyKey = newIdempotencyKey(), signal?: AbortSignal) {
  return apiFetch<CreateUploadResponse>({
    url: '/api/v1/uploads',
    method: 'POST',
    data: body,
    headers: { 'Idempotency-Key': idempotencyKey },
    signal,
  });
}

/** `POST /uploads/{id}/complete`. */
export function completeUpload(id: string, body: CompleteUploadRequest = {}, signal?: AbortSignal) {
  return apiFetch<Upload>({ url: `/api/v1/uploads/${id}/complete`, method: 'POST', data: body, signal });
}

export interface PutProgress {
  loaded: number;
  total: number;
}

/**
 * PUT bytes to a presigned URL (object storage, usually cross-origin: no cookies, no CSRF header). Uses XHR for
 * upload progress. Resolves with the response `ETag` (multipart parts need it; the bucket CORS must expose it).
 */
export function putPresigned(
  request: PresignedRequest,
  body: Blob,
  onProgress?: (p: PutProgress) => void,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(request.method, request.url);
    for (const [k, v] of Object.entries(request.headers)) {
      // The browser sets Content-Length itself and refuses to let scripts set it.
      if (k.toLowerCase() !== 'content-length') xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (e) => onProgress?.({ loaded: e.loaded, total: e.lengthComputable ? e.total : body.size });
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.getResponseHeader('ETag'));
      else reject(new Error(`Upload failed (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Upload failed (network error)'));
    xhr.onabort = () => reject(new DOMException('Upload aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

/**
 * Full upload of one file: create → PUT (single or multipart) → complete. Returns the upload id, ready to be
 * referenced by `POST /ingest` or `POST /documents/{id}/checkin`.
 */
export async function uploadFile(file: File, onProgress?: (p: PutProgress) => void, signal?: AbortSignal): Promise<string> {
  const created = await createUpload(
    { filename: file.name, size: file.size, contentType: file.type || 'application/octet-stream' },
    newIdempotencyKey(),
    signal,
  );
  const report = (loaded: number) => onProgress?.({ loaded: Math.min(loaded, file.size), total: file.size });
  if (created.target.kind === 'single') {
    await putPresigned(created.target.request, file, (p) => report(p.loaded), signal);
    report(file.size);
    await completeUpload(created.id, {}, signal);
    return created.id;
  }
  const { partSize, parts } = created.target;
  const done: Array<{ partNumber: number; etag: string }> = [];
  let base = 0;
  for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) {
    const start = (part.partNumber - 1) * partSize;
    const chunk = file.slice(start, Math.min(start + partSize, file.size));
    const etag = await putPresigned(part, chunk, (p) => report(base + p.loaded), signal);
    if (!etag) throw new Error('Upload failed: storage did not return the part ETag (bucket CORS must expose ETag)');
    done.push({ partNumber: part.partNumber, etag });
    base += chunk.size;
    report(base);
  }
  await completeUpload(created.id, { parts: done }, signal);
  return created.id;
}

/* ------------------------------------------------------------------ ingest (T1.22) */

/** `POST /ingest` (Idempotency-Key) → 202 IngestJob. */
export function createIngest(body: CreateIngestRequest, idempotencyKey = newIdempotencyKey(), signal?: AbortSignal) {
  return apiFetch<IngestJob>({
    url: '/api/v1/ingest',
    method: 'POST',
    data: body,
    headers: { 'Idempotency-Key': idempotencyKey },
    signal,
  });
}

/** `GET /ingest/{id}`. */
export function getIngestJob(id: string, signal?: AbortSignal) {
  return apiFetch<IngestJob>({ url: `/api/v1/ingest/${id}`, method: 'GET', signal });
}

export const getIngestJobQueryKey = (id: string) => ['/api/v1/ingest', id] as const;

/** True once the job will not change any more. */
export function isIngestFinal(job: Pick<IngestJob, 'status'>): boolean {
  return job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
}

/* ------------------------------------------------------------------ content read (T1.28): browser URLs */

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/**
 * Which copy of a redacted version the viewer reads (Phase 11). Absent = the server default (the original for a caller with
 * VIEW_UNREDACTED, the redacted copy for everyone else); `redacted` = `?redacted=true`, the latest redacted copy.
 */
export type ContentVariant = 'redacted';

/** `<img src>` for a rendered page (1-based), cookie-authenticated, same origin. */
export function pageImageUrl(documentId: string, pageNo: number, opts: { size?: PagePreset; version?: number; variant?: ContentVariant } = {}): string {
  return `/api/v1/documents/${documentId}/pages/${pageNo}${query({ size: opts.size ?? 'view', version: opts.version, redacted: opts.variant === 'redacted' ? 'true' : undefined })}`;
}

/** `<img src>` for the document thumbnail. */
export function thumbnailUrl(documentId: string, opts: { version?: number; variant?: ContentVariant } = {}): string {
  return `/api/v1/documents/${documentId}/thumbnail${query({ version: opts.version, redacted: opts.variant === 'redacted' ? 'true' : undefined })}`;
}

/** `<a href>` for the original file (302 to a presigned URL). */
export function contentUrl(documentId: string, opts: { version?: number; disposition?: 'inline' | 'attachment'; variant?: ContentVariant } = {}): string {
  return `/api/v1/documents/${documentId}/content${query({ version: opts.version, disposition: opts.disposition, redacted: opts.variant === 'redacted' ? 'true' : undefined })}`;
}
