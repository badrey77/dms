/**
 * Hand-written types for Phase 1 endpoints that are NOT in `packages/contracts/openapi.json` yet (PIPE's uploads,
 * ingest and content read API, T1.21/T1.22/T1.28). They mirror the Zod DTOs in `packages/contracts/src/content`
 * and `packages/contracts/src/ingest`. When those routes land in the OpenAPI document, regenerate the client and
 * replace these with the generated model (see docs/planning/phase1-interfaces.md, "UI assumptions").
 */
import type { DocumentLock, FolderChild } from '../generated/model';

/* ------------------------------------------------------------------ uploads (T1.21) */

export type UploadStatus = 'pending' | 'uploaded' | 'consumed' | 'expired';

export interface CreateUploadRequest {
  filename: string;
  size: number;
  contentType: string;
  sha256?: string;
}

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

export interface Upload {
  id: string;
  status: UploadStatus;
  filename: string;
  size: number;
  contentType: string;
  createdAt: string;
  expiresAt: string;
}

export interface CreateUploadResponse extends Upload {
  target: UploadTarget;
}

export interface CompleteUploadRequest {
  parts?: Array<{ partNumber: number; etag: string }>;
}

/* ------------------------------------------------------------------ ingest (T1.22) */

export type StageName = 'scan' | 'register' | 'normalize' | 'cleanup' | 'ocr' | 'classify' | 'extract' | 'validate' | 'file';
export type IngestJobStatus = 'queued' | 'running' | 'review' | 'completed' | 'failed' | 'cancelled';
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
  | 'TARGET_NOT_FOUND'
  | 'DOCUMENT_LOCKED'
  | 'STAGE_TIMEOUT'
  | 'MAX_ATTEMPTS'
  | 'INTERNAL';

export interface CreateIngestRequest {
  uploadIds: string[];
  targetFolderId?: string;
  targetDocumentId?: string;
  comment?: string;
  profile?: IngestProfile;
}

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

export interface IngestJob {
  id: string;
  status: IngestJobStatus;
  profile: IngestProfile;
  source: 'upload' | 'checkin' | 'scan' | 'email' | 'form' | 'bulk' | 'api' | 'mobile';
  stage: StageName | null;
  stages: StageName[];
  targetFolderId: string | null;
  targetDocumentId: string | null;
  documentId: string | null;
  versionNo: number | null;
  submittedBy: string;
  items: IngestItem[];
  runs: StageRun[];
  errors: IngestError[];
  result: { duplicateOf?: string } | null;
  createdAt: string;
  updatedAt: string;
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
 * A row of `GET /folders/{id}/children` with the D-16 list fields. The current contract only has
 * `{kind, id, name, updatedAt}`; MASTER_PLAN §3.5 / D-16 add `rights`, `lock`, `status`, `processingStage` and
 * `legalHold`, and the UI assumes an `etag` (`W/"<row_version>"`) so F2 rename can send If-Match. All optional
 * here so the UI degrades when the API does not send them yet.
 */
export interface FolderChildItem extends FolderChild {
  rights?: string[];
  lock?: DocumentLock | null;
  status?: DocumentStatusName;
  processingStage?: string | null;
  legalHold?: boolean;
  etag?: string;
  /** Size in bytes of the current version (documents). */
  size?: number | null;
  /** MIME type of the current version (documents). */
  mime?: string | null;
}
