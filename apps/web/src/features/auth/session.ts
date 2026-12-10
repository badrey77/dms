import { getGetSessionQueryKey, loginUrl, type Session } from '@dms/api-client';
import { createContext, useContext } from 'react';

export const SessionContext = createContext<Session | null>(null);

/** The signed-in session (user + tenant). Only usable below <SessionGate>. */
export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession must be used below <SessionGate>');
  return session;
}

export const sessionQueryKey = getGetSessionQueryKey();

/** Indirection over full-page navigation so tests can observe it (jsdom cannot navigate). */
export const browserNavigation = {
  assign(url: string) {
    window.location.assign(url);
  },
};

let redirecting = false;

/** Current in-app location, used as `returnTo` so login lands on the same URL (T0.43). */
export function currentLocation(): string {
  const { pathname, search, hash } = window.location;
  return `${pathname}${search}${hash}`;
}

/**
 * Full-page navigation to the BFF login (`GET /auth/login?returnTo=...`), which redirects to the tenant's IdP.
 * Never fetched: it must be a top-level navigation so the IdP pages and cookies work.
 */
export function redirectToLogin(returnTo: string = currentLocation()): void {
  if (redirecting) return;
  redirecting = true;
  browserNavigation.assign(loginUrl(returnTo));
}

/** Test hook. */
export function resetRedirectGuard() {
  redirecting = false;
}
