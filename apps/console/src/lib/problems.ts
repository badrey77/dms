import { ApiError, NetworkError } from '@dms/api-client';

const KNOWN: Record<string, string> = {
  SLUG_TAKEN: 'This slug is already used by another workspace.',
  PLATFORM_FORBIDDEN: 'Your account does not have the platform-operator role.',
  INVALID_TRANSITION: 'This is not possible in the workspace’s current state.',
  UNAUTHENTICATED: 'Your session has ended. Sign in again.',
};

/** User-facing message of a failed request: a known code, else the server's detail. */
export function problemMessage(error: unknown): string {
  if (error instanceof NetworkError) return 'The server could not be reached. Check your connection and try again.';
  if (error instanceof ApiError) return KNOWN[error.code] ?? error.problem.detail ?? error.problem.title;
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}
