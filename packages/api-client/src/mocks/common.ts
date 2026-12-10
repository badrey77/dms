import { HttpResponse } from 'msw';
import type { Problem } from '../generated/model';
import { CSRF_COOKIE, readCookie } from '../http/fetcher';
import { buildFolderStore, resolveMockTenant, type MockFolderNode, type MockTenant } from './data';
import { createWorld, type MockWorld } from './world';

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

/** Mock equivalent of completing the OIDC login on the current host. */
export function mockSignIn(hostname: string = typeof window !== 'undefined' ? window.location.hostname : 'localhost') {
  const tenant = resolveMockTenant(hostname);
  if (tenant) storage().removeItem(SIGNED_OUT_KEY(tenant.slug));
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

/** The tenant's in-memory data (folders, documents, uploads, ingest jobs). `dms.mock.sample=1` seeds a richer set. */
export function worldOf(tenant: MockTenant): MockWorld {
  const sample = storage().getItem('dms.mock.sample') === '1';
  const key = `${tenant.slug}:${sample}`;
  let world = worlds.get(key);
  if (!world) {
    world = createWorld(tenant, buildFolderStore(tenant, sample), sample);
    worlds.set(key, world);
  }
  return world;
}

export function folderStore(tenant: MockTenant): Map<string, MockFolderNode> {
  return worldOf(tenant).folders;
}

/** Drops every tenant's mock data (tests). */
export function resetMockData() {
  worlds.clear();
}

export const unauthenticated = () => problem(401, 'UNAUTHENTICATED', 'Authentication required', 'Sign in to continue.');

/** Resolves tenant + session for /api/v1/* requests. */
export function authed(request: Request): TenantResult {
  const result = tenantFor(request);
  if ('error' in result) return result;
  if (!isMockSignedIn(result.tenant.slug)) return { error: unauthenticated() };
  return result;
}
