import { ApiError } from '@dms/api-client';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { isDeactivationError, markAccountDisabled } from '../features/auth/accountState';
import { redirectToLogin } from '../features/auth/session';
import { isSuspendedError, markWorkspaceSuspended } from '../features/tenant/suspended';

/**
 * Any 401 from the API means the session is gone: re-authenticate and come back to the same URL (T0.43).
 * A 403 `TENANT_SUSPENDED` means an operator suspended the workspace (T7.42). A 403 `ACCOUNT_DISABLED` means an administrator disabled the account: show "Your account is disabled" (T2.42).
 */
function onApiError(error: unknown) {
  if (error instanceof ApiError && error.status === 401) redirectToLogin();
  if (isDeactivationError(error)) markAccountDisabled();
  if (isSuspendedError(error)) markWorkspaceSuspended();
}

export function createQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({ onError: onApiError }),
    mutationCache: new MutationCache({ onError: onApiError }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        // Client errors are final; only transient failures (network, 5xx) are retried.
        retry: (failureCount, error) => {
          if (error instanceof ApiError && error.status < 500) return false;
          return failureCount < 2;
        },
      },
      mutations: { retry: false },
    },
  });
}
