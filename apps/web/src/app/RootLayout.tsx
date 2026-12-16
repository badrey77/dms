import { RouterProvider as AriaRouterProvider } from 'react-aria-components';
import { Outlet, useHref, useNavigate, type NavigateOptions } from 'react-router';
import { AppShell } from './AppShell';
import { AccountDisabledPage } from '../features/auth/AccountDisabledPage';
import { useAccountDisabled } from '../features/auth/accountState';
import { SessionGate } from '../features/auth/SessionGate';
import { WorkspaceSuspendedPage } from '../features/errors/ErrorPages';
import { useWorkspaceSuspended } from '../features/tenant/suspended';
import { PreferencesEffects } from '../features/settings/preferences';

declare module 'react-aria-components' {
  interface RouterConfig {
    routerOptions: NavigateOptions;
  }
}

/** Wires React Aria links (Breadcrumbs, Tree items, LinkButton) to client-side routing. */
export function RootLayout() {
  const navigate = useNavigate();
  return (
    <AriaRouterProvider navigate={(to, options) => void navigate(to, options)} useHref={useHref}>
      <Outlet />
    </AriaRouterProvider>
  );
}

/** Everything behind authentication: session guard + app shell (or "Your account is disabled"). */
export function ProtectedLayout() {
  const disabled = useAccountDisabled();
  const suspended = useWorkspaceSuspended();
  return (
    <SessionGate>
      {suspended ? (
        <WorkspaceSuspendedPage />
      ) : disabled ? (
        <AccountDisabledPage />
      ) : (
        <AppShell>
          <PreferencesEffects />
          <Outlet />
        </AppShell>
      )}
    </SessionGate>
  );
}
