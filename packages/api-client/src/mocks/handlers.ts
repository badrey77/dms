import { http, HttpResponse, type HttpHandler } from 'msw';
import type { FolderChildrenPage, FolderWithAncestors, Me, Session } from '../generated/model';
import { CSRF_COOKIE, CSRF_HEADER, readCookie } from '../http/fetcher';
import {
  authed,
  ensureCsrfCookie,
  folderStore,
  hostnameOf,
  isMockSignedIn,
  mockSignOut,
  problem,
  sessionTtlMs,
  tenantFor,
  unauthenticated,
  worldOf,
} from './common';
import { ancestorsOf } from './data';
import { phase1Handlers } from './phase1';
import { childrenOf, etagOf } from './world';

/**
 * Scenario handlers for `VITE_MOCK=1` and tests. They follow the Phase 0 contract, including tenant resolution
 * from the hostname, the BFF session, CSRF double-submit on mutations and problem+json errors, plus the Phase 1
 * routes (documents, uploads, ingest, content) in `./phase1`.
 *
 * Browser-only knobs (localStorage, per origin = per tenant subdomain, like the host-only cookie):
 *   dms.mock.signedOut.<slug> = '1'  -> /auth/session answers 401 (set by POST /auth/logout)
 *   dms.mock.ttlSeconds = '90'       -> session expiresAt = now + 90 s (exercise the expiry warning)
 *   dms.mock.sample = '1'            -> seed a few folders and documents instead of the empty root
 *   dms.mock.stageMs = '700'         -> duration of one ingest stage (0 = jobs finish on the first poll)
 */

export { isMockSignedIn, mockSignIn, mockSignOut, problem } from './common';

const phase0Handlers: HttpHandler[] = [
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
    const me: Me = { user: tenant.user, tenant: { slug: tenant.slug, name: tenant.name }, groups: [], roles: [], permissions: [] };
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
    const world = worldOf(result.tenant);
    const node = world.folders.get(String(params.id));
    if (!node) return problem(404, 'NOT_FOUND', 'Folder not found', 'The folder does not exist or you cannot see it.');
    const { children: _c, ...folder } = node;
    const body: FolderWithAncestors = { ...folder, ancestors: ancestorsOf(world.folders, node) };
    return HttpResponse.json(body, { headers: { ETag: etagOf(world.folderVersions.get(node.id) ?? 1) } });
  }),

  http.get('*/api/v1/folders/:id/children', ({ request, params }) => {
    const result = authed(request);
    if ('error' in result) return result.error;
    const world = worldOf(result.tenant);
    const node = world.folders.get(String(params.id));
    if (!node) return problem(404, 'NOT_FOUND', 'Folder not found', 'The folder does not exist or you cannot see it.');
    const all = childrenOf(world, node.id);
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const items = all.slice(offset, offset + limit);
    const next = offset + limit < all.length ? String(offset + limit) : null;
    const page: FolderChildrenPage = { items, nextCursor: next };
    return HttpResponse.json(page);
  }),
];

export const handlers: HttpHandler[] = [...phase0Handlers, ...phase1Handlers];
