import { ApiError } from '@dms/api-client';
import { useSyncExternalStore } from 'react';

/**
 * "This workspace is suspended" (T7.42): when an operator suspends the workspace, the next API call of every signed-in
 * user answers 403 `TENANT_SUSPENDED`. The query client flags it here and the protected layout swaps the app for the
 * full-page message. Reactivation is picked up by "Try again".
 */
let suspended = false;
const listeners = new Set<() => void>();

export function isSuspendedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === 'TENANT_SUSPENDED';
}

export function markWorkspaceSuspended(value = true) {
  if (suspended === value) return;
  suspended = value;
  for (const l of listeners) l();
}

export function useWorkspaceSuspended(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => suspended,
  );
}
