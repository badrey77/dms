import { isApiError, NetworkError, useGetSession } from '@dms/api-client';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FullPageStatus } from '../../app/FullPageStatus';
import { AccountDisabledPage } from './AccountDisabledPage';
import { isDeactivationError } from './accountState';
import {
  OfflinePage,
  ServerErrorPage,
  WorkspaceNotFoundPage,
  WorkspaceSuspendedPage,
} from '../errors/ErrorPages';
import { SessionContext, redirectToLogin } from './session';

/**
 * Auth guard (T0.43): resolves `GET /auth/session` before rendering the app.
 * - 200: provides the session (user + tenant) to the shell.
 * - 401: full-page redirect to `/auth/login?returnTo=<current URL>`.
 * - 404 TENANT_NOT_FOUND / 403 TENANT_SUSPENDED: workspace pages (D-35).
 * - network failure: offline page with retry.
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const session = useGetSession({
    query: { retry: false, staleTime: 60_000, refetchOnWindowFocus: true, refetchInterval: 5 * 60_000 },
  });
  const unauthenticated = isApiError(session.error) && session.error.status === 401;

  useEffect(() => {
    if (unauthenticated) redirectToLogin();
  }, [unauthenticated]);

  if (session.data) {
    return <SessionContext.Provider value={session.data}>{children}</SessionContext.Provider>;
  }
  if (session.isPending || unauthenticated) {
    return <FullPageStatus label={unauthenticated ? t('session.redirecting') : t('app.loading')} />;
  }
  const error = session.error;
  if (isApiError(error, 'TENANT_NOT_FOUND')) return <WorkspaceNotFoundPage />;
  if (isApiError(error, 'TENANT_SUSPENDED')) return <WorkspaceSuspendedPage />;
  if (isDeactivationError(error)) return <AccountDisabledPage />;
  if (error instanceof NetworkError) return <OfflinePage onRetry={() => void session.refetch()} standalone />;
  return <ServerErrorPage onRetry={() => void session.refetch()} standalone code={isApiError(error) ? error.code : undefined} />;
}
