import { http, HttpResponse, type HttpHandler } from 'msw';
import type { FolderChildrenPage, FolderWithAncestors, Session } from '../generated/model';
import { CSRF_COOKIE, CSRF_HEADER, readCookie } from '../http/fetcher';
import {
  authed,
  currentUser,
  ensureCsrfCookie,
  hostnameOf,
  persistTouchedWorlds,
  isMockSignedIn,
  mockSignOut,
  problem,
  sessionTtlMs,
  tenantFor,
  unauthenticated,
  worldOf,
} from './common';
import { ancestorsOf } from './data';
import { groupRefsOf, permissionsOf, roleRefsOf } from './identity';
import type { MeWithAccess } from '../phase2/types';
import { DEFAULT_PREFERENCES } from '../phase3/types';
import { ctx, folderPlain, folderRights, notFoundFolder, phase1Handlers } from './phase1';
import { phase2Handlers } from './phase2';
import { phase3Handlers } from './phase3';
import { phase4Handlers } from './phase4';
import { phase5Handlers } from './phase5';
import { phase6Handlers } from './phase6';
import { phase7Handlers } from './phase7';
import { phase8Handlers } from './phase8';
import { phase9Handlers } from './phase9';
import { phase10Handlers } from './phase10';
import { phase11Handlers } from './phase11';
import { phase12Handlers } from './phase12';
import { phase13Handlers } from './phase13';
import { phase14Handlers } from './phase14';
import { phase15Handlers } from './phase15';
import { childrenOf, etagOf, rightsFor } from './world';

/**
 * Scenario handlers for `VITE_MOCK=1` and tests. They follow the Phase 0 contract, including tenant resolution
 * from the hostname, the BFF session, CSRF double-submit on mutations and problem+json errors, plus the Phase 1
 * routes (documents, uploads, ingest, content) in `./phase1`.
 *
 * Browser-only knobs (localStorage, per origin = per tenant subdomain, like the host-only cookie):
 *   dms.mock.signedOut.<slug> = '1'  -> /auth/session answers 401 (set by POST /auth/logout)
 *   dms.mock.ttlSeconds = '90'       -> session expiresAt = now + 90 s (exercise the expiry warning)
 *   dms.mock.sample = '1'            -> seed a few folders and documents instead of the empty root
 *   dms.mock.sample = 'phase2'       -> Phase 2 demo seed (Finance / HR trees with group ACLs, admin users)
 *   dms.mock.sample = 'phase3'       -> Phase 3 demo seed (+ Annual report.pdf, 120 pages; INV-4471.pdf v1 and v2)
 *   dms.mock.sample = 'phase4'       -> Phase 4 demo seed (+ scan-receipt.png in HR, tags, a "Contract" template)
 *   dms.mock.sample = 'phase5'       -> Phase 5 demo seed (+ ~25 invoices / HR documents, "Invoice" template, HR / Private)
 *   dms.mock.sample = 'phase8'       -> Phase 8 demo seed (+ scan-arabic-letter.tif and scan-contract-ocr.tif with OCR text, three failed jobs of bob)
 *   dms.mock.sample = 'phase9'       -> Phase 9 demo seed (+ Invoice rules and hints, ivan as indexer, two invoices in review, one claimed by Maria)
 *   dms.mock.sample = 'phase6'       -> Phase 6 demo seed (+ ACME INV-4471 with v1 notes, Finance / To file with 4 documents, Archive 2026)
 *   dms.mock.quotaBytes = '20971520' -> storage limit of the tenant (Phase 7: QUOTA_EXCEEDED on uploads, Admin → Usage)
 *   dms.mock.provisionMs = '1500'    -> how long a new tenant stays Provisioning in the console mock
 *   dms.mock.user.<slug> = 'bob'     -> the signed-in mock user (chosen on the mock login page)
 *   dms.mock.contentFails = '1'      -> GET …/content answers 503 (pdf.js fallback to page images)
 *   dms.mock.persist = '0'           -> keep mock data in memory only (default: saved to localStorage)
 *   dms.mock.stageMs = '700'         -> duration of one ingest stage (0 = jobs finish on the first poll)
 *   dms.mock.holdStage = 'file'      -> ingest jobs wait before that stage until the key is removed (deterministic tests)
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
      user: currentUser(tenant).user,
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
    const u = currentUser(tenant);
    const dir = worldOf(tenant).dir;
    // Phase 2 (CORE): + groups, roles [{id,key,name}] and permissions (D-16).
    const me: MeWithAccess = {
      user: u.user,
      tenant: { slug: tenant.slug, name: tenant.name },
      groups: groupRefsOf(dir, u),
      roles: roleRefsOf(dir, u),
      permissions: permissionsOf(dir, u),
      // Phase 3 (CORE T3.03): the caller's preferences (defaults until they change one).
      preferences: worldOf(tenant).preferences?.get(u.user.id) ?? DEFAULT_PREFERENCES,
    };
    return HttpResponse.json(me);
  }),

  http.get('*/api/v1/folders/root', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const root = c.world.folders.get(c.tenant.rootId);
    const rights = root ? folderRights(c, root.id) : null;
    if (!root || !rights) return notFoundFolder();
    return HttpResponse.json(folderPlain(root, rights));
  }),

  http.get('*/api/v1/folders/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const { world } = c;
    const node = world.folders.get(String(params.id));
    const rights = node ? folderRights(c, node.id) : null;
    if (!node || !rights) return notFoundFolder();
    const ancestors = ancestorsOf(world.folders, node).map((a) => ({ ...a, rights: rightsFor(world, c.me, 'folder', a.id) }));
    const body: FolderWithAncestors = { ...folderPlain(node, rights), ancestors };
    return HttpResponse.json(body, { headers: { ETag: etagOf(world.folderVersions.get(node.id) ?? 1) } });
  }),

  http.get('*/api/v1/folders/:id/children', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const { world } = c;
    const node = world.folders.get(String(params.id));
    if (!node || !folderRights(c, node.id)) return notFoundFolder();
    const all = childrenOf(world, node.id, c.me);
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
    const offset = Number(url.searchParams.get('cursor') ?? 0) || 0;
    const items = all.slice(offset, offset + limit);
    const next = offset + limit < all.length ? String(offset + limit) : null;
    const page: FolderChildrenPage = { items, nextCursor: next };
    return HttpResponse.json(page);
  }),
];

/** Saves the mock worlds a request touched (so they survive full-page navigations, e.g. switching users). */
function persisting(handler: HttpHandler): HttpHandler {
  // `resolver` is protected in MSW's types; wrapping it is the least invasive hook that runs after every route.
  type Resolver = (info: unknown) => unknown;
  const h = handler as unknown as { resolver: Resolver };
  const original = h.resolver;
  h.resolver = async (info) => {
    try {
      return await original(info);
    } finally {
      persistTouchedWorlds();
    }
  };
  return handler;
}

// Phase 4 then Phase 3 first: they extend `GET /documents` (`?q=`, `?checkedOutBy=me`) and Phase 3 overrides Phase 1's
// `content` for PDFs (fall through otherwise).
export const handlers: HttpHandler[] = [...phase15Handlers, ...phase14Handlers, ...phase13Handlers, ...phase12Handlers, ...phase11Handlers, ...phase10Handlers, ...phase9Handlers, ...phase8Handlers, ...phase7Handlers, ...phase6Handlers, ...phase5Handlers, ...phase4Handlers, ...phase3Handlers, ...phase0Handlers, ...phase2Handlers, ...phase1Handlers].map(persisting);
