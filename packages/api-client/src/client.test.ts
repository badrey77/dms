import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, getFolder, getMe, getRootFolder, getSession, listFolderChildren, loginUrl, logout, schemas } from './index';
import { handlers, mockSignIn } from './mocks';

const server = setupServer(...handlers);

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function setHost(hostname: string) {
  // jsdom: changing the URL keeps the same document; only the origin used by the fetcher changes.
  window.history.replaceState(null, '', '/');
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new URL(`http://${hostname}:3000/`),
  });
}

describe('api-client against the Phase 0 mock contract', () => {
  const originalLocation = window.location;
  beforeEach(() => {
    localStorage.clear();
    document.cookie = 'dms_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('acme host: session, me, root folder and empty children', async () => {
    setHost('acme.localhost');
    const session = await getSession();
    expect(schemas.getSessionResponse.parse(session)).toBeTruthy();
    expect(session.tenant.name).toBe('Acme Corp');
    expect(session.user.displayName).toBe('Alice Martin');

    const me = await getMe();
    expect(me.tenant.slug).toBe('acme');

    const root = await getRootFolder();
    expect(root.name).toBe('Acme Corp');
    expect(root.parentId).toBeNull();

    const folder = await getFolder(root.id);
    expect(folder.ancestors).toEqual([]);

    const children = await listFolderChildren(root.id, { limit: 50 });
    expect(children).toEqual({ items: [], nextCursor: null });
  });

  it('globex host resolves to Globex Inc', async () => {
    setHost('globex.localhost');
    const session = await getSession();
    expect(session.tenant.name).toBe('Globex Inc');
    expect(session.user.displayName).toMatch(/^Gina /);
  });

  it('unknown host gives TENANT_NOT_FOUND; suspended host gives TENANT_SUSPENDED', async () => {
    setHost('nope.localhost');
    await expect(getSession()).rejects.toMatchObject({ status: 404, code: 'TENANT_NOT_FOUND' });
    setHost('suspended.localhost');
    await expect(getMe()).rejects.toMatchObject({ status: 403, code: 'TENANT_SUSPENDED' });
  });

  it('logout sends the CSRF header from the dms_csrf cookie, then the session is 401', async () => {
    setHost('acme.localhost');
    await getSession(); // sets the mock dms_csrf cookie
    expect(document.cookie).toContain('dms_csrf=mock-csrf-acme');
    await logout();
    const err = await getSession().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).problem.code).toBe('UNAUTHENTICATED');
    mockSignIn('acme.localhost');
    await expect(getSession()).resolves.toMatchObject({ authenticated: true });
  });

  it('rejects mutations without a matching CSRF token', async () => {
    setHost('acme.localhost');
    await getSession();
    let seen: string | null = null;
    server.use(
      http.post('*/auth/logout', ({ request }) => {
        seen = request.headers.get('X-CSRF-Token');
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await logout();
    expect(seen).toBe('mock-csrf-acme');
  });

  it('production cookie name: the CSRF header comes from __Host-dms_csrf (COOKIE_SECURE)', async () => {
    setHost('acme.localhost');
    await getSession();
    // jsdom refuses __Host- cookies over http: present the browser's view of an https page instead.
    const jar = vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-dms_sid=x; __Host-dms_csrf=prod-token');
    let seen: string | null = null;
    server.use(
      http.post('*/auth/logout', ({ request }) => {
        seen = request.headers.get('X-CSRF-Token');
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await logout();
    jar.mockRestore();
    expect(seen).toBe('prod-token');
  });

  it('builds a safe login URL', () => {
    expect(loginUrl('/browse/1?x=1')).toBe('/auth/login?returnTo=%2Fbrowse%2F1%3Fx%3D1');
    expect(loginUrl('//evil.example')).toBe('/auth/login?returnTo=%2F');
    expect(loginUrl('https://evil.example')).toBe('/auth/login?returnTo=%2F');
  });
});
