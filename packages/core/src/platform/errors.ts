import type { ErrorCode } from '@dms/contracts';

/**
 * An expected failure with a stable problem code. The API's problem+json filter turns it into an
 * RFC 9457 response with the code's status; the worker records it as a permanent job failure.
 */
export class AppError extends Error {
  override name = 'AppError';

  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail ?? code);
  }
}

export const notFound = (detail?: string) => new AppError('NOT_FOUND', detail);
