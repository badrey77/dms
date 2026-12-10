import type { Tx } from '@dms/db';

/**
 * Check-in facade over ingest (D-03): `POST /documents/{id}/checkin {uploadId}` creates an
 * `ingest_job(source='checkin', profile='new_version', target_document_id)`. CORE owns the endpoint; PIPE owns
 * ingest, so PIPE implements this port and provides it under {@link INGEST_SUBMISSION_PORT} from a global module.
 * Until it is bound, check-in with a file answers 501.
 *
 * Runs in CORE's transaction (lock + audit + job + first-stage enqueue commit together). PIPE validates that
 * the upload exists, belongs to `submittedBy` and is `uploaded`, and throws an AppError otherwise.
 */
export interface IngestSubmissionPort {
  submitCheckin(trx: Tx, input: SubmitCheckinInput): Promise<{ ingestJobId: string }>;
}

export interface SubmitCheckinInput {
  documentId: string;
  uploadId: string;
  comment: string | null;
  submittedBy: string;
  /** The request's Idempotency-Key (the API layer also replays the stored response). */
  idempotencyKey: string | null;
}

export const INGEST_SUBMISSION_PORT = Symbol('IngestSubmissionPort');
