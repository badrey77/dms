import { AppError } from '@dms/core';

const KEY_RE = /^[\x21-\x7e]{1,255}$/;

/**
 * Reads the Idempotency-Key header (CONC §3). PIPE services store the key and request hash with the row they
 * create (upload, ingest job), so a replay returns the first result without CORE's generic middleware (T1.08).
 */
export function requireIdempotencyKey(value: string | undefined): string {
  if (!value) throw new AppError('IDEMPOTENCY_KEY_REQUIRED');
  if (!KEY_RE.test(value))
    throw new AppError(
      'VALIDATION_FAILED',
      'Idempotency-Key must be 1-255 visible ASCII characters',
    );
  return value;
}

/** W3C traceparent, passed to the pipeline so stage spans join the request trace. */
export function traceparentOf(value: string | undefined): { traceparent?: string } {
  return value && /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value)
    ? { traceparent: value }
    : {};
}
