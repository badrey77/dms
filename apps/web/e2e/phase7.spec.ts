import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse } from './support/phase1';
import { addOidcProvider, deleteProviderIfPresent, openAdminPage, uploadRefusedByQuota } from './support/phase7';

/**
 * Phase 7 tenant administration on the mock build (VITE_MOCK=1): Admin → Identity providers (IDP_UNREACHABLE, add, mappers,
 * delete), Branding (rename, logo in the header), Support access (approve), Usage (80% warning, quota reached) and the
 * `QUOTA_EXCEEDED` upload and "workspace suspended" states. axe on every new route and dialog. The console has its own spec
 * (`apps/console/e2e`). Keycloak, the login theme and the real quota checks are real-stack only (`pnpm demo:verify 7`).
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signInAsAdmin(page: Page) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: 'Sign in as Ada Admin' }).click();
  await expect(page.getByRole('button', { name: /^Ada Admin ?, account menu$/ })).toBeVisible();
}

test('Phase 7 tenant admin on mocks: identity providers, branding, support access, usage, quota', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAsAdmin(page);

  // Identity providers: empty state, an unreachable issuer, then a working one; mappers; delete.
  await openAdminPage(page, 'Identity providers');
  await expect(page.getByText('No identity provider yet')).toBeVisible();
  await expectNoAxeViolations(page, 'identity providers (empty)');
  await page.getByRole('button', { name: 'Add identity provider' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add an identity provider' });
  await dialog.getByRole('textbox', { name: /^Display name/ }).fill('Initech SSO');
  await dialog.getByRole('textbox', { name: /^Issuer URL/ }).fill('http://unreachable.test/realms/x');
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: 'Identity provider unreachable' })).toBeVisible();
  await expectNoAxeViolations(page, 'identity provider test failure');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await addOidcProvider(page, { displayName: 'Initech SSO', issuer: 'http://auth.test/realms/ext-initech', clientId: 't-initech-broker', clientSecret: 'secret' });
  await expectNoAxeViolations(page, 'identity providers (one provider)');

  await page.getByRole('button', { name: 'Edit the claim and group mappers of Initech SSO' }).click();
  const mappers = page.getByRole('dialog', { name: 'Mappers of Initech SSO' });
  await mappers.getByRole('button', { name: 'Add mapper' }).click();
  await mappers.getByRole('textbox', { name: 'Name' }).fill('engineering');
  await mappers.getByRole('textbox', { name: 'Group' }).fill('Engineering');
  await expectNoAxeViolations(page, 'mappers dialog');
  await mappers.getByRole('button', { name: 'Save mappers' }).click();
  await expect(mappers).toBeHidden();

  await page.getByRole('button', { name: 'Test connection to Initech SSO' }).click();
  await expect(page.getByRole('region', { name: 'Connection test result' }).getByText('Connection works')).toBeVisible();
  await deleteProviderIfPresent(page, 'Initech SSO');
  await expect(page.getByText('No identity provider yet')).toBeVisible();

  // Branding: rename updates the header; a logo replaces the default mark.
  await openAdminPage(page, 'Branding');
  await expectNoAxeViolations(page, 'branding');
  await page.getByRole('textbox', { name: /^Name/ }).fill('Acme Group');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByTestId('tenant-name')).toHaveText('Acme Group');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.getByTestId('logo-file').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByText('Logo saved')).toBeVisible();
  await expect(page.getByTestId('tenant-logo')).toBeVisible();
  await expectNoAxeViolations(page, 'branding with logo');

  // Support access: the seeded request from the operator is approved for 1 hour.
  await openAdminPage(page, 'Support access');
  await expect(page.getByText('1 request is waiting for your decision.')).toBeVisible();
  await expectNoAxeViolations(page, 'support access');
  await page.getByRole('button', { name: 'Approve access for Olga Operator' }).click();
  const approve = page.getByRole('dialog', { name: /Approve support access/ });
  await expectNoAxeViolations(page, 'approve support access dialog');
  await approve.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Revoke access of Olga Operator' })).toBeVisible();

  // Usage: normal, then the 80% warning, then the quota reached with a refused upload.
  await openAdminPage(page, 'Usage');
  await expect(page.getByRole('progressbar', { name: 'Storage' })).toBeVisible();
  await expectNoAxeViolations(page, 'usage');
  await page.evaluate(() => localStorage.setItem('dms.mock.quotaBytes', String(Math.round((1.2 * 1024 ** 3) / 0.85))));
  await page.reload();
  await expect(page.getByText(/Storage is at 85%/)).toBeVisible();
  await expectNoAxeViolations(page, 'usage with warning');

  await page.evaluate(() => localStorage.setItem('dms.mock.quotaBytes', String(20 * 1024 ** 2)));
  await gotoBrowse(page);
  const upload = await uploadRefusedByQuota(page, 'Acme Corp', { name: 'big.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(25 * 1024 ** 2, 1) }, 'Storage quota exceeded (20 MB)');
  await expectNoAxeViolations(page, 'quota exceeded upload');
  await upload.getByRole('button', { name: /Close|Cancel/ }).first().click();
  await openAdminPage(page, 'Usage');
  await expect(page.getByRole('progressbar', { name: 'Storage' })).toContainText('of 20 MB');
  await expect(page.getByText(/Storage quota reached/)).toBeVisible();
});

test('a suspended workspace shows the full-page message', async ({ page }) => {
  await page.goto(`http://suspended.localhost:${PORT}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'Workspace suspended' })).toBeVisible();
  await expect(page.getByText(/This workspace is suspended/)).toBeVisible();
  await expectNoAxeViolations(page, 'workspace suspended');
});
