import { ToastProvider } from '@dms/ui';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { createBrowserRouter, RouterProvider, type RouteObject } from 'react-router';
import { AppErrorBoundary } from './AppErrorBoundary';
import { i18n } from './i18n';
import { createQueryClient } from './queryClient';
import { routes as appRoutes } from './routes';

function Toasts({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <ToastProvider label={t('app.notifications')} dismissLabel={t('app.dismiss')}>
      {children}
    </ToastProvider>
  );
}

export interface AppProps {
  /** Injected in tests. */
  queryClient?: QueryClient;
  routes?: RouteObject[];
  createRouter?: (routes: RouteObject[]) => ReturnType<typeof createBrowserRouter>;
}

export function App({ queryClient: injectedClient, routes = appRoutes, createRouter = createBrowserRouter }: AppProps) {
  const [queryClient] = useState(() => injectedClient ?? createQueryClient());
  const [router] = useState(() => createRouter(routes));
  return (
    <AppErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <Toasts>
            <RouterProvider router={router} />
          </Toasts>
        </QueryClientProvider>
      </I18nextProvider>
    </AppErrorBoundary>
  );
}
