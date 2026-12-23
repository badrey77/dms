import { ToastProvider } from '@dms/ui';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { I18nProvider } from 'react-aria-components';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { createBrowserRouter, RouterProvider, type RouteObject } from 'react-router';
import { AppErrorBoundary } from './AppErrorBoundary';
import { i18n, intlLocale } from './i18n';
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

/** React Aria follows the UI language: direction (menus, popovers, arrow keys, sliders), dates and numbers. */
function AriaLocale({ children }: { children: React.ReactNode }) {
  const { i18n: inst } = useTranslation();
  return <I18nProvider locale={intlLocale(inst.language)}>{children}</I18nProvider>;
}

export function App({ queryClient: injectedClient, routes = appRoutes, createRouter = createBrowserRouter }: AppProps) {
  const [queryClient] = useState(() => injectedClient ?? createQueryClient());
  const [router] = useState(() => createRouter(routes));
  return (
    <AppErrorBoundary>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <AriaLocale>
            <Toasts>
              <RouterProvider router={router} />
            </Toasts>
          </AriaLocale>
        </QueryClientProvider>
      </I18nextProvider>
    </AppErrorBoundary>
  );
}
