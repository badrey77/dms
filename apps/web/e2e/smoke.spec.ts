import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PORT = process.env.E2E_PORT ?? '4173';
const host = (sub: string) => `http://${sub}.localhost:${PORT}`;

async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  const summary = results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
  expect(summary).toEqual([]);
}

test.describe('Phase 0 smoke (mocks)', () => {
  test('acme: shell shows tenant and user; Browse shows the empty root', async ({ page }) => {
    await page.goto(host('acme') + '/');
    await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
    await expect(page.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
    await expect(page).toHaveTitle('Home · Acme Corp · DMS');
    await expectNoAxeViolations(page);

    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Acme Corp' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
    await expect(page.getByRole('treegrid', { name: 'Folder tree' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused(); // route change focus
    await expectNoAxeViolations(page);
  });

  test('keyboard: the skip link is the first tab stop and moves focus to main', async ({ page }) => {
    await page.goto(host('acme') + '/browse');
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to main content' });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('main#main')).toBeFocused();
  });

  test('globex: separate tenant on its own subdomain', async ({ page }) => {
    await page.goto(host('globex') + '/browse');
    await expect(page.getByTestId('tenant-name')).toHaveText('Globex Inc');
    await expect(page.getByRole('button', { name: /^Gina .* ?, account menu$/ })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Globex Inc' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
  });

  test('unknown host: "Workspace not found"', async ({ page }) => {
    await page.goto(host('nope') + '/');
    await expect(page.getByRole('heading', { level: 1, name: 'Workspace not found' })).toBeVisible();
    await expectNoAxeViolations(page);
  });

  test('suspended tenant: "Workspace suspended"', async ({ page }) => {
    await page.goto(host('suspended') + '/');
    await expect(page.getByRole('heading', { level: 1, name: 'Workspace suspended' })).toBeVisible();
    await expectNoAxeViolations(page);
  });

  test('sign out, then 401 → login → back to the same URL', async ({ page }) => {
    await page.goto(host('acme') + '/');
    await page.getByRole('button', { name: /^Alice Martin ?, account menu$/ }).click();
    await expectNoAxeViolations(page); // open menu
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'You have signed out' })).toBeVisible();
    await expectNoAxeViolations(page);

    // A protected deep link now bounces through /auth/login with returnTo.
    await page.goto(host('acme') + '/browse?view=list');
    await expect(page).toHaveURL(/\/auth\/login\?returnTo=%2Fbrowse%3Fview%3Dlist$/);
    await expectNoAxeViolations(page);
    await page.getByRole('button', { name: 'Sign in as Alice Martin' }).click();
    await expect(page).toHaveURL(host('acme') + '/browse?view=list');
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();

    // Signing out on acme does not affect globex (per-subdomain session).
    await page.goto(host('globex') + '/');
    await expect(page.getByTestId('tenant-name')).toHaveText('Globex Inc');
  });

  test('unknown page: 404 inside the shell', async ({ page }) => {
    await page.goto(host('acme') + '/does-not-exist');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
    await expectNoAxeViolations(page);
  });
});
