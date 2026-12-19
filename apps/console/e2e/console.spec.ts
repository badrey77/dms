import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Platform console on the mock build: sign in, tenants list, create a tenant (Provisioning, then Active), tenant detail
 * (quota override, usage charts, suspend, reactivate, support access request) and the platform audit. axe on every route
 * and dialog.
 */
async function expectNoAxeViolations(page: Page, context: string) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .exclude('[data-live-announcer]')
    .analyze();
  const summary = results.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => `${n.target.join(' ')} ${n.html.slice(0, 140)}`).join(', ')}`);
  expect(summary, `axe violations ${context}`).toEqual([]);
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('dms.mock.provisionMs', '2500'));
});

test('console journey on mocks', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Platform console' })).toBeVisible();
  await expectNoAxeViolations(page, 'signed-out page');
  await page.getByRole('button', { name: 'Sign in' }).click();

  // Step 1: tenant list with Acme and Globex.
  await expect(page.getByRole('heading', { level: 1, name: 'Tenants' })).toBeVisible();
  const grid = page.getByRole('grid', { name: 'Tenants' });
  await expect(grid.getByRole('row', { name: /Acme Corp/ })).toContainText('Active');
  await expect(grid.getByRole('row', { name: /Globex Inc/ })).toContainText(/trial/i);
  await expectNoAxeViolations(page, 'tenants list');

  // Step 2: new tenant, Provisioning then Active.
  await page.getByRole('button', { name: 'New tenant' }).click();
  const dialog = page.getByRole('dialog', { name: 'New tenant' });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Initech');
  await dialog.getByRole('textbox', { name: /^First administrator e-mail/ }).fill('ian@initech.test');
  await expectNoAxeViolations(page, 'new tenant dialog');
  await dialog.getByRole('button', { name: 'Create tenant' }).click();
  const progress = page.getByRole('dialog', { name: 'Creating the workspace' });
  await expect(progress.getByText('Provisioning')).toBeVisible();
  await expect(progress.getByText('Active')).toBeVisible({ timeout: 30_000 });
  await expectNoAxeViolations(page, 'tenant created');
  await progress.getByRole('link', { name: 'Open tenant' }).click();

  // Step 6 (operator side): storage quota 20 MB; step 8: suspend and reactivate.
  await expect(page.getByRole('heading', { level: 1, name: 'Initech' })).toBeVisible();
  await page.getByRole('textbox', { name: /^Storage \(MB\)/ }).fill('20');
  await page.getByRole('button', { name: 'Save quota' }).click();
  await expect(page.getByText('Quota of Initech saved')).toBeVisible();
  await expect(page.getByRole('img', { name: /^Storage, last 30 days/ })).toBeVisible();
  await expectNoAxeViolations(page, 'tenant detail');

  await page.getByRole('button', { name: 'Suspend' }).click();
  const suspend = page.getByRole('dialog', { name: 'Suspend Initech' });
  await expectNoAxeViolations(page, 'suspend dialog');
  await suspend.getByRole('textbox', { name: /^Reason/ }).fill('demo suspension');
  await suspend.getByRole('button', { name: 'Suspend workspace' }).click();
  await expect(page.getByText(/demo suspension/)).toBeVisible();
  await page.getByRole('button', { name: 'Reactivate' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByRole('button', { name: 'Suspend' })).toBeVisible();

  // Step 9: request support access.
  await page.getByRole('button', { name: 'Request support access' }).click();
  const ask = page.getByRole('dialog', { name: /Request support access to Initech/ });
  await ask.getByRole('textbox', { name: /^Reason/ }).fill('ticket 42');
  await ask.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByRole('grid', { name: 'Support access requests' }).getByText('ticket 42')).toBeVisible();

  // Audit lists what happened.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Audit' }).click();
  const audit = page.getByRole('grid', { name: 'Platform audit' });
  await expect(audit.getByText('tenant.suspended')).toBeVisible();
  await expect(audit.getByText('support_access.requested')).toBeVisible();
  await expectNoAxeViolations(page, 'platform audit');

  // Sign out returns to the sign-in page.
  await page.getByTestId('operator-menu').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
});

test('a failed provisioning can be retried', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'New tenant' }).click();
  const dialog = page.getByRole('dialog', { name: 'New tenant' });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Failing Co');
  await dialog.getByRole('textbox', { name: /^First administrator e-mail/ }).fill('f@failing.test');
  await dialog.getByRole('button', { name: 'Create tenant' }).click();
  await expect(page.getByRole('dialog', { name: 'Creating the workspace' }).getByText('Failed', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('link', { name: 'Open tenant' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Provisioning failed' })).toBeVisible();
  await expectNoAxeViolations(page, 'failed provisioning');
  await page.getByRole('button', { name: 'Retry provisioning' }).click();
  await expect(page.getByRole('button', { name: 'Suspend' })).toBeVisible({ timeout: 30_000 });
});

test('volumes: capacity, bytes and objects per volume and tenant, edit a capacity, last GC and scrub', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Volumes' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Volumes' })).toBeVisible();
  const grid = page.getByRole('grid', { name: 'Volumes' });
  await expect(grid.getByRole('row', { name: /primary/ })).toContainText('100 GB');
  await expect(page.getByRole('grid', { name: 'Usage per tenant' }).getByRole('row', { name: /acme/ }).first()).toBeVisible();
  await expect(page.getByRole('grid', { name: 'Maintenance runs' }).getByRole('row', { name: /acme/ })).toContainText('deleted');
  await expectNoAxeViolations(page, 'volumes');

  await page.getByRole('textbox', { name: /^Capacity of renditions/ }).fill('50');
  await page.getByRole('button', { name: 'Save capacity of renditions' }).click();
  await expect(grid.getByRole('row', { name: /renditions/ })).toContainText('50 GB');
});
