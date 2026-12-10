import { expect, test, type Page } from '@playwright/test';

/**
 * Phase 0 demo script (docs/demo/phase-0.md, steps 3–8) in a real browser against the running compose stack
 * (`pnpm demo:phase0`, then `pnpm demo:verify 0`). Nothing is mocked: Keycloak realms, BFF, API, RLS.
 * Step 6 (cross-tenant token, RLS in psql) is `tools/demo/cross-tenant-probe.mjs`, which demo:verify also runs.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const host = (sub: string) => `http://${sub}.localhost:${PORT}`;

async function keycloakSignIn(page: Page, username: string, password: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 0 demo', () => {
  test('steps 3–4: acme local login, then globex is separate and signs in through Globex SSO', async ({ page }) => {
    // Step 3: the Acme realm login, then the shell with tenant + user, and the empty root.
    await page.goto(host('acme') + '/');
    await expect(page).toHaveURL(/\/\/auth\.localhost:8180\/realms\/t-acme\//);
    await keycloakSignIn(page, 'alice', 'demo');
    await expect(page).toHaveURL(new RegExp(`^${host('acme')}/`));
    await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
    await expect(page.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Acme Corp' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();

    // Step 4: same browser, globex: not signed in, its own realm, which offers the brokered IdP.
    await page.goto(host('globex') + '/');
    await expect(page).toHaveURL(/\/\/auth\.localhost:8180\/realms\/t-globex\//);
    const sso = page.getByRole('link', { name: /Globex SSO/ });
    await expect(sso).toBeVisible();
    await sso.click();
    await expect(page).toHaveURL(/\/realms\/ext-globex\//);
    await keycloakSignIn(page, 'gina', 'demo');
    await expect(page).toHaveURL(new RegExp(`^${host('globex')}/`));
    await expect(page.getByTestId('tenant-name')).toHaveText('Globex Inc');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Globex Inc' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();

    // acme is still signed in as alice (per-subdomain sessions).
    await page.goto(host('acme') + '/');
    await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
  });

  test("step 5: alice's password does not work on the Globex login page", async ({ page }) => {
    await page.goto(host('globex') + '/');
    await expect(page).toHaveURL(/\/realms\/t-globex\//);
    await keycloakSignIn(page, 'alice', 'demo');
    await expect(page.getByText('Invalid username or password.')).toBeVisible();
    await expect(page).toHaveURL(/\/realms\/t-globex\//);
  });

  test('step 7: /api/v1/me without a session is a 401 problem; an unknown workspace says so', async ({ page }) => {
    const res = await page.goto(host('acme') + '/api/v1/me');
    expect(res?.status()).toBe(401);
    expect(res?.headers()['content-type']).toContain('application/problem+json');
    expect(await res?.json()).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });

    await page.goto(host('nope') + '/');
    await expect(page.getByRole('heading', { level: 1, name: 'Workspace not found' })).toBeVisible();
  });

  test('step 8: platform.localhost serves the console shell', async ({ page }) => {
    await page.goto(host('platform') + '/');
    await expect(page.getByRole('heading', { level: 1, name: 'Platform console' })).toBeVisible();
    await expect(page).toHaveTitle('Platform console · DMS');
  });
});
