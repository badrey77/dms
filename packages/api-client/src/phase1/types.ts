/**
 * Hand-written helper types for PIPE's uploads, ingest and content routes (T1.21/T1.22/T1.28). The request and
 * response bodies (`CreateUploadRequest`, `CreateUploadResponse`, `Upload`, `CompleteUploadRequest`,
 * `CreateIngestRequest`, `IngestJob`, ...) come from the generated model; what stays here are names the generated
 * model only has as anonymous unions (presigned targets, stage runs, error codes) and the D-16 list helpers.
 */
import type { Document, FolderChild } from '../generated/model';

/* ------------------------------------------------------------------ uploads (T1.21) */

export interface PresignedRequest {
  method: 'PUT';
  url: string;
  /** Headers the client must send exactly. */
  headers: Record<string, string>;
  expiresAt: string;
}

export interface PresignedPart extends PresignedRequest {
  partNumber: number;
}

export type UploadTarget =
  | { kind: 'single'; request: PresignedRequest }
  | { kind: 'multipart'; partSize: number; parts: PresignedPart[] };

/* ------------------------------------------------------------------ ingest (T1.22) */

export type StageName = 'scan' | 'register' | 'normalize' | 'cleanup' | 'ocr' | 'classify' | 'extract' | 'validate' | 'file';
export type IngestProfile = 'minimal' | 'full' | 'new_version' | 'eform';
export type IngestErrorCode =
  | 'MALWARE'
  | 'UNSUPPORTED_TYPE'
  | 'FILE_TOO_LARGE'
  | 'QUOTA_EXCEEDED'
  | 'SIZE_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'CORRUPT_FILE'
  | 'DUPLICATE'
  | 'UPLOAD_NOT_FOUND'
  | 'OCR_FAILED'
  | 'CONVERSION_FAILED'
  | 'TARGET_NOT_FOUND'
  | 'DOCUMENT_LOCKED'
  | 'STAGE_TIMEOUT'
  | 'MAX_ATTEMPTS'
  | 'INTERNAL';

export interface IngestError {
  stage: StageName | null;
  code: IngestErrorCode;
  message: string;
  attempt: number;
  retryable: boolean;
  at: string;
}

export interface StageRun {
  stage: StageName;
  attempt: number;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  startedAt: string | null;
  finishedAt: string | null;
  error: IngestError | null;
}

export interface IngestItem {
  uploadId: string;
  role: 'primary' | 'attachment' | 'email_body' | 'form_data';
  orderNo: number;
  filename: string;
  sha256: string | null;
  mimeType: string | null;
}

/* ------------------------------------------------------------------ content read (T1.28) */

export type PagePreset = 'thumb' | 'view' | 'zoom';

/* ------------------------------------------------------------------ children list fields (D-16) */

export type DocumentStatusName =
  | 'captured'
  | 'processing'
  | 'review'
  | 'filed'
  | 'in_workflow'
  | 'active'
  | 'retained'
  | 'disposition_pending'
  | 'disposed'
  | 'failed'
  | 'trashed';

/**
 * A row of `GET /folders/{id}/children` with the D-16 list fields. The generated `FolderChild` carries CORE's
 * Phase 1 fields (rights, status, lock, ...); `rowVersion` is added here for If-Match (`W/"<rowVersion>"`, see
 * `etagOf`).
 */
export interface FolderChildItem extends FolderChild {
  /** Optimistic-concurrency counter; the resource's ETag is `W/"<rowVersion>"` (see `etagOf`). */
  rowVersion?: number;
}

/** `Document` with CORE's Phase 1 additions (until the generated model is regenerated from the new contract). */
export type Phase1Document = Document & { rowVersion?: number; failureReason?: string | null };

/** The weak ETag the API sends for a resource at `rowVersion` (`W/"<rowVersion>"`). */
export const etagOf = (rowVersion: number): string => `W/"${rowVersion}"`;
