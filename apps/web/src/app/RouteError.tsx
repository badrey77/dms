import { ApiError, NetworkError } from '@dms/api-client';
import { isRouteErrorResponse, useRouteError } from 'react-router';
import { ForbiddenPage, NotFoundPage, OfflinePage, ServerErrorPage } from '../features/errors/ErrorPages';

/**
 * Route error boundary (React Router `errorElement`). Inside the shell it keeps navigation available; at the root
 * (`standalone`) it renders its own landmarks.
 */
export function RouteError({ standalone }: { standalone?: boolean }) {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFoundPage />;
  if (error instanceof ApiError && error.status === 404) return <NotFoundPage />;
  if (error instanceof ApiError && error.status === 403) return <ForbiddenPage />;
  if (error instanceof NetworkError) return <OfflinePage standalone={standalone} />;
  if (import.meta.env.DEV) console.error(error);
  return <ServerErrorPage standalone={standalone} code={error instanceof ApiError ? error.code : undefined} />;
}
