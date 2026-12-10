import { http, HttpResponse, type HttpHandler } from 'msw';
import type { FolderChildrenPage, FolderWithAncestors, Me, Problem, Session } from '../generated/model';
import { CSRF_COOKIE, CSRF_HEADER, readCookie } from '../http/fetcher';
import { ancestorsOf, buildFolderStore, resolveMockTenant, type MockFolderNode, type MockTenant } from './data';

/**
 * Scenario handlers for `VITE_MOCK=1` and tests. They follow the Phase 0 contract, including tenant resolution
 * from the hostname, the BFF session, CSRF double-submit on mutations and problem+json errors.
 *
 * Browser-only knobs (localStorage, per origin = per tenant subdomain, like the host-only cookie):
 *   dms.mock.signedOut.<slug> = '1'  -> /auth/session answers 401 (set by POST /auth/logout)
 *   dms.mock.ttlSeconds = '90'       -> session expiresAt = now + 90 s (exercise the expiry warning)
 *   dms.mock.sample = '1'            -> seed a few folders instead of the empty root
 */

const SIGNED_OUT_KEY = (slug: string) => `dms.mock.signedOut.${slug}`;
const memoryStorage = new Map<string, string>();

function storage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* access denied */
  }
  return {
    getItem: (k: string) => memoryStorage.get(k) ?? null,
    setItem: (k: string, v: string) => void memoryStorage.set(k, v),
    removeItem: (k: string) => void memoryStorage.delete(k),
  };
}

function hostnameOf(request: Request): string {
  return new URL(request.url).hostname;
}

export function problem(status: number, code: string, title: string, detail?: string) {
  const body: Problem = { type: `https://dms.example/problems/${code.toLowerCase()}`, title, status, code, detail };
  return HttpResponse.json(body, { status, headers: { 'Content-Type': 'application/problem+json' } });
}

type TenantResult = { tenant: MockTenant } | { error: Response };

function tenantFor(request: Request): TenantResult {
  const tenant = resolveMockTenant(hostnameOf(request));
  if (!tenant) return { error: problem(404, 'TENANT_NOT_FOUND', 'Workspace not found', 'No workspace is configured for this address.') };
  if (tenant.status === 'suspended')
    return { error: problem(403, 'TENANT_SUSPENDED', 'Workspace suspended', 'This workspace has been suspended.') };
  return { tenant };
}

export function isMockSignedIn(slug: string): boolean {
  return storage().getItem(SIGNED_OUT_KEY(slug)) !== '1';
}

/** Mock equivalent of completing the OIDC login on the current host. */
export function mockSignIn(hostname: string = typeof window !== 'undefined' ? window.location.hostname : 'localhost') {
  const tenant = resolveMockTenant(hostname);
  if (tenant) storage().removeItem(SIGNED_OUT_KEY(tenant.slug));
}

export function mockSignOut(hostname: string = typeof window !== 'undefined' ? window.location.hostname : 'localhost') {
  const tenant = resolveMockTenant(hostname);
  if (tenant) storage().setItem(SIGNED_OUT_KEY(tenant.slug), '1');
}

function sessionTtlMs(): number {
  const ttl = Number(storage().getItem('dms.mock.ttlSeconds'));
  return (Number.isFinite(ttl) && ttl > 0 ? ttl : 30 * 60) * 1000;
}

function ensureCsrfCookie(tenant: MockTenant) {
  if (typeof document !== 'undefined' && !readCookie(CSRF_COOKIE)) {
    document.cookie = `${CSRF_COOKIE}=mock-csrf-${tenant.slug}; path=/; SameSite=Lax`;
  }
}

const stores = new Map<string, Map<string, MockFolderNode>>();
function folderStore(tenant: MockTenant) {
  const sample = storage().getItem('dms.mock.sample') === '1';
  const key = `${tenant.slug}:${sample}`;
  let store = stores.get(key);
  if (!store) {
    store = buildFolderStore(tenant, sample);
    stores.set(key, store);
  }
  return store;
}

/** Resolves tenant + session for /api/v1/* requests. */
function authed(request: Request): TenantResult {
  const result = tenantFor(request);
  if ('error' in result) return result;
  if (!isMockSignedIn(result.tenant.slug)) {
    return { error: problem(401, 'UNAUTHENTICATED', 'Authentication required', 'Sign in to continue.') };
  }
  return result;
}

const unauthenticated = () => problem(401, 'UNAUTHENTICATED', 'Authentication required', 'Sign in to continue.');

export const handlers: HttpHandler[] = [
  http.get('*/auth/session', ({ request }) => {
    const result = tenantFor(request);
    if ('error' in result) return result.error;
    const { tenant } = result;
    if (!isMockSignedIn(tenant.slug)) return unauthenticated();
    ensureCsrfCookie(tenant);
    const session: Session = {
      authenticated: true,
      user: tenant.user,
      tenant: { slug: tenant.slug, name: tenant.name },
      expiresAt: new Date(Date.now() + sessionTtlMs()).toISOString(),
    };
    return HttpResponse.json(session);
  }),

  http.post('*/auth/logout', ({ request }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const expected = readCookie(CSRF_COOKIE);
    if (expected && request.headers.get(CSRF_HEADER) !== expected) {
      return problem(403, 'CSRF_INVALID', 'Invalid CSRF token');
    }
    mockSignOut(hostnameOf(request));
    // Like the BFF: 200 {redirectUrl}; null = no IdP end-session hop, the SPA shows /signed-out.
    return HttpResponse.json({ redirectUrl: null });
  }),

  http.get('*/api/v1/me', ({ request }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const { tenant } = result;
    const me: Me = { user: tenant.user, tenant: { slug: tenant.slug, name: tenant.name } };
    return HttpResponse.json(me);
  }),

  http.get('*/api/v1/folders/root', ({ request }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const root = folderStore(result.tenant).get(result.tenant.rootId);
    if (!root) return problem(404, 'NOT_FOUND', 'Folder not found');
    const { children: _c, ...folder } = root;
    return HttpResponse.json(folder);
  }),

  http.get('*/api/v1/folders/:id', ({ request, params }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const store = folderStore(result.tenant);
    const node = store.get(String(params.id));
    if (!node) return problem(404, 'NOT_FOUND', 'Folder not found', 'The folder does not exist or you cannot see it.');
    const { children: _c, ...folder } = node;
    const body: FolderWithAncestors = { ...folder, ancestors: ancestorsOf(store, node) };
    return HttpResponse.json(body);
  }),

  http.get('*/api/v1/folders/:id/children', ({ request, params }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const node = folderStore(result.tenant).get(String(params.id));
    if (!node) return problem(404, 'NOT_FOUND', 'Folder not found', 'The folder does not exist or you cannot see it.');
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const items = node.children.slice(offset, offset + limit);
    const next = offset + limit < node.children.length ? String(offset + limit) : null;
    const page: FolderChildrenPage = { items, nextCursor: next };
    return HttpResponse.json(page);
  }),
];
