import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, grid, openRow } from './support/phase1';

/**
 * Permanent deletion from the Trash and text re-extraction, on the mock build (VITE_MOCK=1, `dms.mock.sample=phase6`).
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const DOC = 'Budget-2027.pdf';

test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase6');
  });
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: 'Sign in as Ada Admin' }).click();
  await expect(page.getByRole('button', { name: /^Ada Admin ?, account menu$/ })).toBeVisible();
});

async function openFinance(page: Page) {
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await expect(grid(page, 'Finance')).toBeVisible();
}

async function trashAndOpenTrash(page: Page) {
  await openFinance(page);
  await grid(page, 'Finance').getByRole('rowheader', { name: DOC }).click();
  await page.keyboard.press('Delete');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Move to trash' }).click();
  await expect(grid(page, 'Finance').getByRole('rowheader', { name: DOC })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Trash' }).click();
  await expect(page.getByRole('grid', { name: 'Trash' })).toBeVisible();
}

test('delete permanently: typed name, refusals, then the row goes', async ({ page }) => {
  await trashAndOpenTrash(page);
  const trash = page.getByRole('grid', { name: 'Trash' });
  await trash.getByRole('button', { name: `Delete permanently: ${DOC}` }).click();
  const dialog = page.getByRole('dialog', { name: `Delete “${DOC}” permanently?` });
  const confirm = dialog.getByRole('button', { name: 'Delete permanently' });
  await dialog.getByRole('textbox').fill('budget');
  await expect(confirm).toBeDisabled();
  await expectNoAxeViolations(page, 'purge dialog');
  await dialog.getByRole('textbox').fill(DOC);

  await page.evaluate(() => localStorage.setItem('dms.mock.purgeRefusal', 'LEGAL_HOLD_ACTIVE'));
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('A document under legal hold cannot be deleted.');
  await page.evaluate(() => localStorage.setItem('dms.mock.purgeRefusal', 'CONFIRMATION_MISMATCH'));
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('What you typed does not match.');

  await confirm.click();
  await expect(page.getByText(`“${DOC}” permanently deleted`).first()).toBeVisible();
  await expect(page.getByRole('rowheader', { name: DOC })).toHaveCount(0);
});

test('empty trash needs the typed words', async ({ page }) => {
  await trashAndOpenTrash(page);
  await page.getByRole('button', { name: 'Empty trash' }).click();
  const dialog = page.getByRole('dialog', { name: 'Empty the trash?' });
  const confirm = dialog.getByRole('button', { name: 'Empty trash' });
  await dialog.getByRole('textbox').fill('empty');
  await expect(confirm).toBeDisabled();
  await expectNoAxeViolations(page, 'empty trash dialog');
  await dialog.getByRole('textbox').fill('EMPTY TRASH');
  await confirm.click();
  await expect(page.getByText(/Trash emptied: \d+ documents? permanently deleted/).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('The trash is empty')).toBeVisible();
});

test('re-extract text of one document and of all documents', async ({ page }) => {
  await openFinance(page);
  await grid(page, 'Finance').getByRole('rowheader', { name: DOC }).dblclick();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Re-extract text' }).click();
  await expect(page.getByText('The text of this document is being extracted again').first()).toBeVisible();

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Pipeline' }).click();
  await page.getByRole('button', { name: 'Re-extract all text' }).click();
  await expect(page.getByText('The text of all documents is being extracted again').first()).toBeVisible();
  await expectNoAxeViolations(page, 'pipeline page');
});

test('an administrator sees the whole workspace trash, with who deleted each document', async ({ page }) => {
  await trashAndOpenTrash(page);
  const trash = page.getByRole('grid', { name: 'Trash' });
  const scope = page.getByRole('radiogroup', { name: 'Show' });
  await expect(scope.getByRole('radio', { name: 'Whole workspace' })).toBeChecked();
  await expect(trash.getByRole('columnheader', { name: 'Deleted by' })).toBeVisible();
  await expect(trash.getByRole('row').filter({ hasText: DOC })).toContainText('Ada Admin');
  await scope.getByRole('radio', { name: 'Deleted by me' }).click();
  await expect(trash.getByRole('columnheader', { name: 'Deleted by' })).toHaveCount(0);
  await expect(trash.getByRole('rowheader', { name: DOC })).toBeVisible();
  await expectNoAxeViolations(page, 'trash scope');
});
