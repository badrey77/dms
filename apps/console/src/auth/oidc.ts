/**
 * OIDC authorization-code + PKCE sign-in of the operator against realm `platform` (client `dms-console`, public).
 * Tokens live in sessionStorage (tab-scoped, gone when the tab closes); the API only ever sees the access token as a
 * bearer. Mock mode (`VITE_MOCK=1`) skips Keycloak: any "Sign in" press is an operator.
 */

export const MOCK = import.meta.env.VITE_MOCK === '1';
export const CLIENT_ID = 'dms-console';
export const CALLBACK_PATH = '/signin-callback'; // not under /auth/: the edge routes that prefix to the API

const DEV_ISSUER = 'http://auth.localhost:8180/realms/platform';

/**
 * Public issuer of the platform realm. `VITE_PLATFORM_ISSUER` (build time) wins; on `platform.<domain>` (devMS, any
 * domain but `localhost`) it is `auth.<domain>` on the same scheme and port; otherwise the dev stack's Keycloak.
 */
export function platformIssuer(loc: { protocol: string; hostname: string; port: string }, override?: string): string {
  if (override) return override;
  const m = /^platform\.(.+)$/.exec(loc.hostname);
  if (m && m[1] !== 'localhost') return `${loc.protocol}//auth.${m[1]}${loc.port ? `:${loc.port}` : ''}/realms/platform`;
  return DEV_ISSUER;
}

export const ISSUER: string = platformIssuer(typeof location === 'undefined' ? { protocol: 'http:', hostname: 'platform.localhost', port: '' } : location, import.meta.env.VITE_PLATFORM_ISSUER);

const KEY = 'dms.console.tokens';
const PENDING = 'dms.console.pkce';
const MOCK_SIGNED_IN = 'dms.console.mockSignedIn';

export interface Tokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Epoch ms. */
  expiresAt: number;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export const browserNavigation = {
  assign(url: string) {
    window.location.assign(url);
  },
};

export function loadTokens(): Tokens | null {
  if (MOCK) return sessionStorage.getItem(MOCK_SIGNED_IN) === '1' ? { accessToken: 'mock-operator-token', expiresAt: Number.MAX_SAFE_INTEGER } : null;
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Tokens) : null;
  } catch {
    return null;
  }
}

function saveTokens(t: Tokens | null) {
  if (t) sessionStorage.setItem(KEY, JSON.stringify(t));
  else sessionStorage.removeItem(KEY);
}

async function tokenRequest(body: Record<string, string>): Promise<Tokens> {
  const res = await fetch(`${ISSUER}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
  });
  if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
  const json = (await res.json()) as { access_token: string; refresh_token?: string; id_token?: string; expires_in: number };
  return { accessToken: json.access_token, refreshToken: json.refresh_token, idToken: json.id_token, expiresAt: Date.now() + json.expires_in * 1000 };
}

/** Full-page redirect to the Keycloak login (PKCE S256), coming back to `returnTo` after the callback. */
export async function signIn(returnTo = '/'): Promise<void> {
  if (MOCK) {
    sessionStorage.setItem(MOCK_SIGNED_IN, '1');
    window.location.assign(returnTo);
    return;
  }
  const verifier = random(48);
  const state = random(16);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state, returnTo }));
  const url = new URL(`${ISSUER}/protocol/openid-connect/auth`);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    scope: 'openid profile email',
    redirect_uri: `${window.location.origin}${CALLBACK_PATH}`,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  browserNavigation.assign(url.toString());
}

/** On `/signin-callback?code&state`: exchanges the code; returns where to go next, or null when this is not a callback. */
export async function completeSignIn(): Promise<string | null> {
  if (window.location.pathname !== CALLBACK_PATH) return null;
  const params = new URLSearchParams(window.location.search);
  const pending = JSON.parse(sessionStorage.getItem(PENDING) ?? 'null') as { verifier: string; state: string; returnTo: string } | null;
  sessionStorage.removeItem(PENDING);
  const code = params.get('code');
  if (!pending || !code || params.get('state') !== pending.state) throw new Error('The sign-in response did not match this browser session. Try again.');
  saveTokens(
    await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: `${window.location.origin}${CALLBACK_PATH}` }),
  );
  return pending.returnTo.startsWith('/') && !pending.returnTo.startsWith('//') ? pending.returnTo : '/';
}

/** Silent renewal with the refresh token; null (and signed out) when it is no longer valid. */
export async function refresh(): Promise<Tokens | null> {
  if (MOCK) return loadTokens();
  const current = loadTokens();
  if (!current?.refreshToken) return null;
  try {
    const next = await tokenRequest({ grant_type: 'refresh_token', refresh_token: current.refreshToken });
    saveTokens(next);
    return next;
  } catch {
    saveTokens(null);
    return null;
  }
}

/** Ends the Keycloak session too (RP-initiated logout), returning to the console. */
export function signOut(): void {
  if (MOCK) {
    sessionStorage.removeItem(MOCK_SIGNED_IN);
    window.location.assign('/');
    return;
  }
  const idToken = loadTokens()?.idToken;
  saveTokens(null);
  const url = new URL(`${ISSUER}/protocol/openid-connect/logout`);
  url.searchParams.set('post_logout_redirect_uri', `${window.location.origin}/`);
  url.searchParams.set('client_id', CLIENT_ID);
  if (idToken) url.searchParams.set('id_token_hint', idToken);
  browserNavigation.assign(url.toString());
}
