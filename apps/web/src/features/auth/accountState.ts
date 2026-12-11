import { ApiError } from '@dms/api-client';
import { useSyncExternalStore } from 'react';

/**
 * "Your account is disabled" (T2.42): an administrator deactivated the signed-in user, so every API call answers
 * 403 `USER_DEACTIVATED`. The query client flags it here and the protected layout swaps the app for a full-page
 * message (the next click after deactivation shows it).
 */
let disabled = false;
const listeners = new Set<() => void>();

export const USER_DEACTIVATED = 'USER_DEACTIVATED';

export function isDeactivationError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && error.code === USER_DEACTIVATED;
}

export function markAccountDisabled(value = true) {
  if (disabled === value) return;
  disabled = value;
  for (const l of listeners) l();
}

export function useAccountDisabled(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => disabled,
  );
}
