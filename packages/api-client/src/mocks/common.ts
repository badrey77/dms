import { seedWorkflowDemo } from './phase12engine';
import { seedRecordsDemo } from './phase14state';
import { seedDispositionDemo } from './phase15state';
import { seedReviewDemo } from './phase9seed';
import { HttpResponse } from 'msw';
import type { Problem } from '../generated/model';
import { CSRF_COOKIE, readCookie } from '../http/fetcher';
import { buildFolderStore, resolveMockTenant, type MockFolderNode, type MockTenant } from './data';
import type { MockUser } from './identity';
import { createWorld, type MockSample, type MockWorld } from './world';

/** Shared plumbing of the mock handlers: tenant from hostname, session knobs, problem+json, per-tenant data. */

const SIGNED_OUT_KEY = (slug: string) => `dms.mock.signedOut.${slug}`;
const memoryStorage = new Map<string, string>();

export function storage() {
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

export function hostnameOf(request: Request): string {
  return new URL(request.url).hostname;
}

export function problem(status: number, code: string, title: string, detail?: string, extra?: Record<string, unknown>) {
  const body: Problem = { type: `https://dms.example/problems/${code.toLowerCase()}`, title, status, code, detail, ...extra };
  return HttpResponse.json(body, { status, headers: { 'Content-Type': 'application/problem+json' } });
}

export type TenantResult = { tenant: MockTenant } | { error: Response };

export function tenantFor(request: Request): TenantResult {
  const tenant = resolveMockTenant(hostnameOf(request));
  if (!tenant) return { error: problem(404, 'TENANT_NOT_FOUND', 'Workspace not found', 'No workspace is configured for this address.') };
  if (tenant.status === 'suspended')
    return { error: problem(403, 'TENANT_SUSPENDED', 'Workspace suspended', 'This workspace has been suspended.') };
  return { tenant };
}

export function isMockSignedIn(slug: string): boolean {
  return storage().getItem(SIGNED_OUT_KEY(slug)) !== '1';
}

/** Mock equivalent of completing the OIDC login on the current host, optionally as another user (username). */
export function mockSignIn(hostname: string = typeof window !== 'undefined' ? window.location.hostname : 'localhost', username?: string) {
  const tenant = resolveMockTenant(hostname);
  if (!tenant) return;
  storage().removeItem(SIGNED_OUT_KEY(tenant.slug));
  if (username) setMockUser(tenant.slug, username);
}

export function mockSignOut(hostname: string = typeof window !== 'undefined' ? window.location.hostname : 'localhost') {
  const tenant = resolveMockTenant(hostname);
  if (tenant) storage().setItem(SIGNED_OUT_KEY(tenant.slug), '1');
}

export function sessionTtlMs(): number {
  const ttl = Number(storage().getItem('dms.mock.ttlSeconds'));
  return (Number.isFinite(ttl) && ttl > 0 ? ttl : 30 * 60) * 1000;
}

export function ensureCsrfCookie(tenant: MockTenant) {
  if (typeof document !== 'undefined' && !readCookie(CSRF_COOKIE)) {
    document.cookie = `${CSRF_COOKIE}=mock-csrf-${tenant.slug}; path=/; SameSite=Lax`;
  }
}

const worlds = new Map<string, MockWorld>();
const touched = new Set<string>();

/** JSON with Map support, to keep a world in localStorage across reloads (user switches reload the page). */
const replacer = (_k: string, v: unknown) => (v instanceof Map ? { __map: [...v.entries()] } : v);
const reviver = (_k: string, v: unknown) =>
  v && typeof v === 'object' && '__map' in v ? new Map((v as { __map: [unknown, unknown][] }).__map) : v;
const WORLD_KEY = (key: string) => `dms.mock.world.${key}`;

function sampleKind(): MockSample {
  const v = storage().getItem('dms.mock.sample');
  return v === 'phase2' || v === 'phase3' || v === 'phase4' || v === 'phase5' || v === 'phase6' || v === 'phase8' || v === 'phase9' || v === 'phase12' || v === 'phase14' || v === 'phase15' ? v : v === '1';
}

/**
 * The tenant's data (folders, documents, ACLs, users, uploads, ingest jobs). `dms.mock.sample=1` seeds the Phase 1
 * sample set, `dms.mock.sample=phase2` the Phase 2 demo seed, `phase3` the Phase 3 one. Worlds are saved to localStorage after every request
 * (`persistTouchedWorlds`) so they survive the full-page navigations of sign-out / sign-in as another user.
 */
export function worldOf(tenant: MockTenant): MockWorld {
  const sample = sampleKind();
  const key = `${tenant.slug}:${sample}`;
  let world = worlds.get(key);
  if (!world) {
    const saved = storage().getItem(WORLD_KEY(key));
    if (saved) {
      try {
        world = JSON.parse(saved, reviver) as MockWorld;
      } catch {
        world = undefined;
      }
    }
    if (!world) {
      world = createWorld(tenant, buildFolderStore(tenant, sample === true), sample);
      if (sample === 'phase9') seedReviewDemo(world);
      if (sample === 'phase12') seedWorkflowDemo(world);
      if (sample === 'phase14' || sample === 'phase15') seedRecordsDemo(world);
      if (sample === 'phase15') seedDispositionDemo(world);
    }
    worlds.set(key, world);
  }
  touched.add(key);
  return world;
}

/** Writes the worlds used by the current request back to localStorage. */
export function persistTouchedWorlds() {
  if (storage().getItem('dms.mock.persist') === '0') return touched.clear();
  for (const key of touched) {
    const world = worlds.get(key);
    if (!world) continue;
    try {
      storage().setItem(WORLD_KEY(key), JSON.stringify(world, replacer));
    } catch {
      /* quota: keep in memory only */
    }
  }
  touched.clear();
}

const USER_KEY = (slug: string) => `dms.mock.user.${slug}`;

/** Chooses the mock user for a tenant (by username); null = the tenant's default (first) user. */
export function setMockUser(slug: string, username: string | null) {
  if (username) storage().setItem(USER_KEY(slug), username);
  else storage().removeItem(USER_KEY(slug));
}

/** The signed-in mock user of a tenant (default: the first user of its directory, e.g. alice). */
export function currentUser(tenant: MockTenant): MockUser {
  const users = worldOf(tenant).dir.users;
  const name = storage().getItem(USER_KEY(tenant.slug));
  return users.find((u) => u.username === name) ?? users[0]!;
}

export function folderStore(tenant: MockTenant): Map<string, MockFolderNode> {
  return worldOf(tenant).folders;
}

/** Drops every tenant's mock data (tests). */
export function resetMockData() {
  worlds.clear();
  touched.clear();
}

export const unauthenticated = () => problem(401, 'UNAUTHENTICATED', 'Authentication required', 'Sign in to continue.');

export const userDeactivated = () =>
  problem(403, 'ACCOUNT_DISABLED', 'Account disabled', 'Your account has been disabled. Contact your administrator.');

/** Resolves tenant + session for /api/v1/* requests; a disabled user gets 403 `ACCOUNT_DISABLED` (T2.05). */
export function authed(request: Request): TenantResult {
  const result = tenantFor(request);
  if ('error' in result) return result;
  if (!isMockSignedIn(result.tenant.slug)) return { error: unauthenticated() };
  if (currentUser(result.tenant).status === 'disabled') return { error: userDeactivated() };
  return result;
}
