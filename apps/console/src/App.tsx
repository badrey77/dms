import { ApiError } from '@dms/api-client';
import { Banner, Button, EmptyState, Spinner, ToastProvider } from '@dms/ui';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { RouterProvider as AriaRouterProvider } from 'react-aria-components';
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useHref, useNavigate, type NavigateOptions } from 'react-router';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { AuditPage } from './features/AuditPage';
import { TenantDetailPage } from './features/TenantDetailPage';
import { TenantsPage } from './features/TenantsPage';
import { VolumesPage } from './features/VolumesPage';
import { Shell } from './Shell';

declare module 'react-aria-components' {
  interface RouterConfig {
    routerOptions: NavigateOptions;
  }
}

function SignedOut() {
  const auth = useAuth();
  return (
    <main id="main" tabIndex={-1} className="min-h-dvh grid place-items-center bg-canvas p-6 outline-none">
      <div className="bg-surface border border-subtle rounded-card max-w-md w-full">
        <EmptyState
          headingLevel={1}
          icon="lock"
          title="Platform console"
          description="Sign in with your operator account to manage tenants, quotas and support access."
          actions={
            <Button variant="primary" onPress={auth.signIn}>
              Sign in
            </Button>
          }
        />
        {auth.error && (
          <div className="p-4">
            <Banner tone="danger" role="alert">
              {auth.error}
            </Banner>
          </div>
        )}
      </div>
    </main>
  );
}

function Frame() {
  const navigate = useNavigate();
  return (
    <AriaRouterProvider navigate={(to, options) => void navigate(to, options)} useHref={useHref}>
      <Outlet />
    </AriaRouterProvider>
  );
}

function Gate() {
  const auth = useAuth();
  if (auth.status === 'loading')
    return (
      <div className="min-h-dvh grid place-items-center bg-canvas">
        <Spinner label="Signing in" />
      </div>
    );
  if (auth.status === 'signedOut') return <SignedOut />;
  return <Shell />;
}

export const routes = [
  {
    element: <Frame />,
    children: [
      {
        element: <Gate />,
        children: [
          { path: '/', element: <Navigate to="/tenants" replace /> },
          { path: '/tenants', element: <TenantsPage /> },
          { path: '/tenants/:id', element: <TenantDetailPage /> },
          { path: '/volumes', element: <VolumesPage /> },
          { path: '/audit', element: <AuditPage /> },
          { path: '*', element: <Navigate to="/tenants" replace /> },
        ],
      },
    ],
  },
];

function Inner() {
  const auth = useAuth();
  const expired = useRef(auth.expired);
  expired.current = auth.expired;
  const queryClient = useMemo(() => {
    const on = (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) {
        expired.current();
        void queryClient.invalidateQueries();
      }
    };
    const queryClient: QueryClient = new QueryClient({
      queryCache: new QueryCache({ onError: on }),
      mutationCache: new MutationCache({ onError: on }),
      defaultOptions: {
        queries: { staleTime: 15_000, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2 },
        mutations: { retry: false },
      },
    });
    return queryClient;
  }, []);
  const router = useMemo(() => createBrowserRouter(routes), []);
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider label="Notifications" dismissLabel="Dismiss">
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  );
}

/** Platform operator console (platform.<domain>, D-39): OIDC against realm `platform`, then tenants and audit. */
export function App() {
  return (
    <AuthProvider>
      <Inner />
    </AuthProvider>
  );
}
