import { Injectable } from '@nestjs/common';
import type { Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';

/**
 * CoreIngestPort (T0.11, frozen in Phase 0): the only way the PIPE pipeline creates or changes repository
 * state. Implemented by CORE in T1.06 (`CoreIngestService`); the `register` and `file` stages (T1.25) call it.
 * Phase 1 adds one optional method (`recordPageCount`), so Phase 0 fakes still type-check.
 *
 * Every method runs inside the pipeline stage's tenant transaction (`trx`, opened by the queue worker
 * wrapper with the job's TenantContext), so repository rows, the stage run and the next-stage enqueue
 * commit together. Every method is idempotent on `ingestJobId`: replays return the first result.
 */
export interface CoreIngestPort {
  /**
   * `register` stage. New document (status `captured`, version 1) when `target.kind === 'folder'`;
   * version n+1 when `target.kind === 'document'` (check-in; the caller holds the lock, which is released).
   */
  registerFromIngest(trx: Tx, input: RegisterFromIngestInput): Promise<RegisterFromIngestResult>;

  /** `file` stage: `filed → active` (D-10 amendment 2), or a no-op for `new_version` jobs. */
  fileFromIngest(trx: Tx, input: FileFromIngestInput): Promise<void>;

  /** Pipeline-driven status changes: `captured → processing` at the first later stage, or `failed`. */
  requestTransition(trx: Tx, input: RequestTransitionInput): Promise<void>;

  /**
   * Phase 1 addition: `normalize` learns the page count after `register`. Fills `document_version.page_count`
   * once (no-op when already set). Optional so Phase 0 fakes stay valid; CORE's implementation always has it.
   */
  recordPageCount?(trx: Tx, input: RecordPageCountInput): Promise<void>;

  /**
   * Phase 9 addition (T9.22, T9.23): `validate` and the review submit write the captured metadata: the template, the typed
   * values with source, confidence and page box, audit and events. Optional so earlier fakes stay valid.
   */
  applyCapturedMetadata?(trx: Tx, input: ApplyCapturedMetadataInput): Promise<void>;
}

export interface ApplyCapturedMetadataInput {
  ingestJobId: string;
  documentId: string;
  templateId: string;
  /** The reviewer, or the user who submitted the ingest job. */
  userId: string;
  via: 'extraction' | 'review';
  values: {
    fieldKey: string;
    value: unknown;
    confidence: number | null;
    source: 'extraction' | 'review' | 'import';
    bbox: { page: number; x: number; y: number; w: number; h: number } | null;
  }[];
}

export interface RecordPageCountInput {
  documentId: string;
  versionId: string;
  pageCount: number;
}

export interface IngestOriginal {
  /** sha256 hex of the promoted original (`file_blob (tenant_id, sha256)`). */
  blobSha256: string;
  mime: string;
  sizeBytes: number;
  originalFilename: string | null;
  pageCount: number | null;
}

export interface RegisterFromIngestInput {
  ingestJobId: string;
  /** The submitting user (actor for audit and `created_by`). */
  submittedBy: string;
  target: { kind: 'folder'; folderId: string; name: string } | { kind: 'document'; documentId: string };
  original: IngestOriginal;
  comment?: string;
  /** Job profile (D-04): `minimal` for new documents, `new_version` for check-ins. */
  profile: 'minimal' | 'new_version' | (string & {});
}

export interface RegisterFromIngestResult {
  documentId: string;
  versionId: string;
  versionNo: number;
  /** False on replay (the job was already registered). */
  created: boolean;
}

export interface FileFromIngestInput {
  ingestJobId: string;
  documentId: string;
}

export interface RequestTransitionInput {
  ingestJobId: string;
  documentId: string;
  to: 'processing' | 'failed' | 'review';
  /** Current stage for `processingStage`, e.g. `normalize`. */
  stage?: string;
  /** Failure code for `failed`, e.g. `MALWARE`, `UNSUPPORTED_TYPE`. */
  reason?: string;
}

/** DI token for the port. */
export const CORE_INGEST_PORT = Symbol('CoreIngestPort');

/** Phase 0 placeholder (no longer bound; `CoreIngestService` is). Kept for tests that need a failing port. */
@Injectable()
export class NotImplementedCoreIngestPort implements CoreIngestPort {
  async registerFromIngest(): Promise<RegisterFromIngestResult> {
    throw new AppError('NOT_IMPLEMENTED', 'CoreIngestPort.registerFromIngest arrives in T1.06');
  }
  async fileFromIngest(): Promise<void> {
    throw new AppError('NOT_IMPLEMENTED', 'CoreIngestPort.fileFromIngest arrives in T1.06');
  }
  async requestTransition(): Promise<void> {
    throw new AppError('NOT_IMPLEMENTED', 'CoreIngestPort.requestTransition arrives in T1.06');
  }
}
