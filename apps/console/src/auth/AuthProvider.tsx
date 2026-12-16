import { setBearerTokenProvider } from '@dms/api-client';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { completeSignIn, loadTokens, refresh, signIn, signOut, type Tokens } from './oidc';

type Status = 'loading' | 'signedOut' | 'signedIn';

interface AuthValue {
  status: Status;
  error: string | null;
  signIn: () => void;
  signOut: () => void;
  /** Called when the API answers 401: try to renew, else fall back to signed out. */
  expired: () => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}

let current: Tokens | null = null;
setBearerTokenProvider(() => current?.accessToken);

/** Owns the operator's tokens: finishes the OIDC callback, renews before expiry, exposes sign in / out. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const returnTo = await completeSignIn();
        if (returnTo) window.history.replaceState(null, '', returnTo);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        window.history.replaceState(null, '', '/');
      }
      current = loadTokens();
      if (current && current.expiresAt < Date.now() + 5000) current = await refresh();
      if (!cancelled) setStatus(current ? 'signedIn' : 'signedOut');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (status !== 'signedIn' || !current || current.expiresAt === Number.MAX_SAFE_INTEGER) return;
    const timer = window.setTimeout(
      () =>
        void refresh().then((t) => {
          current = t;
          if (!t) setStatus('signedOut');
        }),
      Math.max(1000, current.expiresAt - Date.now() - 30_000),
    );
    return () => window.clearTimeout(timer);
  }, [status]);

  const expired = useCallback(() => {
    void refresh().then((t) => {
      current = t;
      if (!t) setStatus('signedOut');
    });
  }, []);

  const value = useMemo<AuthValue>(
    () => ({ status, error, signIn: () => void signIn(window.location.pathname + window.location.search), signOut, expired }),
    [status, error, expired],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
