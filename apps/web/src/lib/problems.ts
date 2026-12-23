import { ApiError, NetworkError, type IngestError } from '@dms/api-client';
import type { TFunction } from 'i18next';

/** User-facing message for a failed request: a known problem `code`, else the server's detail, else generic. */
export function problemMessage(error: unknown, t: TFunction): string {
  if (error instanceof NetworkError) return t('problems.NETWORK');
  if (error instanceof ApiError) {
    // The server words these with the figures ("Storage quota exceeded (20 MB)"), better than a fixed sentence.
    if ((error.code === 'QUOTA_EXCEEDED' || error.code === 'IDP_UNREACHABLE') && error.problem.detail) return error.problem.detail;
    if (error.code === 'RATE_LIMITED') return t('problems.RATE_LIMITED');
    // Lifecycle guards (Phase 14): the codes carry the holds, the words come from the locale (the screen may be stale).
    if (error.code === 'RECORD_FROZEN') return t('records.reason.RECORD_FROZEN');
    if (error.code === 'LEGAL_HOLD_ACTIVE') {
      const holds = (error.problem as { holds?: Array<{ name: string }> }).holds ?? [];
      if (holds.length > 0) return t('records.reason.LEGAL_HOLD_ACTIVE', { names: holds.map((h) => h.name).join(', '), count: holds.length });
    }
    const known = t(`problems.${error.code}`, { defaultValue: '' });
    if (known) return known;
    return error.problem.detail ?? error.problem.title ?? t('problems.UNKNOWN');
  }
  if (error instanceof Error && error.message) return error.message;
  return t('problems.UNKNOWN');
}

/** "Failed: malware detected" style reason for an ingest job error. */
export function ingestErrorMessage(error: IngestError | undefined, t: TFunction): string {
  if (!error) return t('ingest.failedGeneric');
  return t(`ingest.errors.${error.code}`, { defaultValue: error.message });
}

export function isVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 412 || error.code === 'VERSION_CONFLICT');
}

export function isNameConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'NAME_CONFLICT';
}
