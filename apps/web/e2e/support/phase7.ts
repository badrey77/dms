import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations, type UploadFile } from './phase1';

/**
 * Phase 7 tenant-admin steps (identity providers, usage, quota upload), shared by the mock spec (`e2e/phase7.spec.ts`)
 * and the real-stack demo (`e2e/demo/phase7.demo.ts`). Roles and visible text only.
 */

/** Admin navigation entry (needs `admin.tenant`), then waits for the page heading. */
export async function openAdminPage(page: Page, name: 'Identity providers' | 'Branding' | 'Support access' | 'Usage' | 'Users') {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

export interface OidcProvider {
  displayName: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** Add identity provider → OIDC; tests the connection (expects the success banner) and saves. */
export async function addOidcProvider(page: Page, p: OidcProvider) {
  await page.getByRole('button', { name: 'Add identity provider' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add an identity provider' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Display name/ }).fill(p.displayName);
  await dialog.getByRole('textbox', { name: /^Issuer URL/ }).fill(p.issuer);
  await dialog.getByRole('textbox', { name: /^Client ID/ }).fill(p.clientId);
  await dialog.getByLabel(/^Client secret/).fill(p.clientSecret);
  await expectNoAxeViolations(page, 'add identity provider dialog');
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByText('Connection works')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('grid', { name: 'Identity providers' }).getByText(p.displayName)).toBeVisible();
}

/** Deletes the provider when it is listed (re-runnable demos). */
export async function deleteProviderIfPresent(page: Page, displayName: string) {
  const button = page.getByRole('button', { name: `Delete ${displayName}` });
  if (await button.isVisible().catch(() => false)) {
    await button.click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(button).toBeHidden();
  }
}

/** Upload dialog with a file the quota refuses: the file ends up failed with the server's message. */
export async function uploadRefusedByQuota(page: Page, folderName: string, file: UploadFile, message: string | RegExp) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Upload to ${folderName}` });
  await expect(dialog).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose files…' }).click();
  await (await chooser).setFiles(file as Parameters<import('@playwright/test').FileChooser['setFiles']>[0]);
  await dialog.getByRole('button', { name: /^Upload 1 file$/ }).click();
  await expect(dialog.getByText(message)).toBeVisible({ timeout: 60_000 });
  return dialog;
}
