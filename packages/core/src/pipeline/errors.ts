import type { IngestErrorCode } from '@dms/contracts';
import { BlobNotFoundError } from '@dms/storage';
import { ImagingError } from '../content/imaging.client.js';
import { AppError } from '../platform/errors.js';

/**
 * A typed stage failure (PIPE §2.5). Permanent errors (bad input, malware, limits, rights) fail the job at once;
 * retryable ones (network, S3 5xx, sidecar 5xx/timeouts) go back to the queue until the stage's retry limit.
 */
export class StageError extends Error {
  override name = 'StageError';
  constructor(
    readonly code: IngestErrorCode,
    message: string,
    readonly retryable = false,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** Maps anything a stage throws to a StageError. Unknown errors are retryable `INTERNAL`. */
export function classifyError(e: unknown): StageError {
  if (e instanceof StageError) return e;
  if (e instanceof ImagingError) {
    if (e.retryable) return new StageError('INTERNAL', e.message, true, { cause: e });
    if (e.code === 'UNSUPPORTED_TYPE')
      return new StageError('UNSUPPORTED_TYPE', e.message, false, { cause: e });
    if (e.code === 'LIMIT_EXCEEDED')
      return new StageError('FILE_TOO_LARGE', e.message, false, { cause: e });
    if (e.code === 'UNSUPPORTED_LANGUAGE')
      return new StageError('OCR_FAILED', e.message, false, { cause: e });
    if (e.code === 'SOURCE_NOT_FOUND')
      return new StageError('INTERNAL', e.message, true, { cause: e });
    return new StageError('CORRUPT_FILE', e.message, false, { cause: e });
  }
  if (e instanceof AppError) {
    switch (e.code) {
      case 'DOCUMENT_LOCKED':
        return new StageError('DOCUMENT_LOCKED', e.message, false, { cause: e });
      case 'NOT_FOUND':
      case 'ACL_DENIED':
      case 'FORBIDDEN':
        return new StageError('TARGET_NOT_FOUND', e.message, false, { cause: e });
      case 'QUOTA_EXCEEDED':
        return new StageError('QUOTA_EXCEEDED', e.message, false, { cause: e });
      case 'SERVICE_UNAVAILABLE':
        return new StageError('INTERNAL', e.message, true, { cause: e });
      default:
        return new StageError('INTERNAL', `${e.code}: ${e.message}`, false, { cause: e });
    }
  }
  if (e instanceof BlobNotFoundError)
    return new StageError('UPLOAD_NOT_FOUND', e.message, false, { cause: e });
  return new StageError('INTERNAL', e instanceof Error ? e.message : String(e), true, { cause: e });
}
