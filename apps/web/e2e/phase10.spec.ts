import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';

/**
 * Phase 10 on the mock build (VITE_MOCK=1): Upload > Import with manifest (dry run with the row error and its line, then the import),
 * the batch view (live counts, rows with errors), and Admin > Capture sources with maintenance. The real pipeline (200 files, watched
 * folder, mailbox) is real-stack only (`pnpm demo:verify 10`). axe runs on every new screen and dialog.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('dms.mock.batchMs', '3000'));
});

async function signInAs(page: Page, displayName: string, returnTo = '%2F') {
  await page.goto(`${acme}/auth/login?returnTo=${returnTo}`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

const csv = (rows: string[]) => ({ name: 'manifest.csv', mimeType: 'text/csv', buffer: Buffer.from(['file,folder,template,invoice_number', ...rows].join('\n')) });
const zip = { name: 'bulk.zip', mimeType: 'application/zip', buffer: Buffer.from([0x50, 0x4b, 3, 4]) };
const rows = (n: number, bad = -1) => Array.from({ length: n }, (_, i) => `${i === 4 ? 'corrupt-' : ''}inv-${i + 1}.pdf,/,${i + 2 === bad ? 'Invoce' : 'invoice'},${1000 + i}`);

test('import with a manifest: dry run shows the error by line, the import runs, the batch view counts to completed', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAs(page, 'Alice Martin');
  await page.goto(`${acme}/browse`);
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('button', { name: 'Import with manifest' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import with manifest' });
  await expectNoAxeViolations(page, 'import with manifest');

  await dialog.locator('input[type="file"]').first().setInputFiles(csv(rows(12, 7)));
  await dialog.locator('input[type="file"]').last().setInputFiles(zip);
  await dialog.getByRole('button', { name: 'Dry run' }).click();
  await expect(dialog.getByTestId('manifest-errors')).toContainText("row 7: unknown template 'Invoce'");
  await expect(dialog.getByRole('button', { name: 'Import' })).toBeDisabled();
  await expectNoAxeViolations(page, 'dry run errors');

  // Fix the CSV, dry run again, then import.
  await dialog.locator('input[type="file"]').first().setInputFiles(csv(rows(12)));
  await dialog.getByRole('button', { name: 'Dry run' }).click();
  await expect(dialog.getByText('Dry run passed: all 12 rows are valid. Nothing was imported yet.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Import' }).click();

  await expect(page.getByRole('heading', { level: 1, name: 'bulk.zip' })).toBeVisible();
  const counts = page.getByTestId('batch-counts');
  await expect(counts).toContainText(/Running|Queued/);
  await expectNoAxeViolations(page, 'batch view while running');
  await expect(counts).toContainText(/Completed\s*11/, { timeout: 20_000 });
  await expect(counts).toContainText(/Failed\s*1/);
  await expect(page.getByRole('progressbar', { name: 'Progress' })).toContainText('12 of 12 rows finished');

  await page.getByRole('button', { name: /Show/ }).click();
  await page.getByRole('option', { name: 'Rows with errors' }).click();
  const grid = page.getByRole('grid', { name: 'Rows' });
  await expect(grid.getByRole('row')).toHaveCount(2);
  await expect(grid).toContainText('corrupt-inv-5.pdf');
  await expect(grid).toContainText('The file could not be read');
  await expectNoAxeViolations(page, 'batch view with errors');

  // My imports lists the batch.
  await page.getByRole('link', { name: 'Back to My imports' }).click();
  await expect(page.getByRole('grid', { name: 'Bulk imports' }).getByRole('link', { name: 'bulk.zip' })).toBeVisible();
});

test('admin: capture sources, poll now, create a watched folder, maintenance run', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAs(page, 'Ada Admin', '%2Fadmin%2Fcapture-sources');
  await expect(page.getByRole('heading', { level: 1, name: 'Capture sources' })).toBeVisible();
  const grid = page.getByRole('grid', { name: 'Capture sources' });
  await expect(grid.getByRole('row', { name: /Scanner 1/ })).toContainText('Watched folder');
  await expect(grid.getByRole('row', { name: /Demo mailbox/ })).toContainText('IMAP mailbox');
  await expectNoAxeViolations(page, 'capture sources');

  await grid.getByRole('button', { name: 'Poll now: Scanner 1' }).click();
  await expect(page.getByText('Polling “Scanner 1”')).toBeVisible();

  await page.getByRole('button', { name: 'New source' }).click();
  const dialog = page.getByRole('dialog', { name: 'New capture source' });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Mailroom');
  await dialog.getByRole('textbox', { name: /^Folder \(below/ }).fill('mailroom');
  await dialog.getByRole('button', { name: 'Choose folder' }).click();
  await dialog.getByRole('row', { name: /Acme Corp/ }).click();
  await expectNoAxeViolations(page, 'new capture source');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Created “Mailroom”')).toBeVisible();
  await expect(grid.getByRole('row', { name: /Mailroom/ })).toContainText('Never polled');

  const maint = page.getByTestId('maintenance');
  await expect(maint).toContainText('Garbage collection');
  await maint.scrollIntoViewIfNeeded();
  await maint.getByRole('button', { name: 'Run now: Garbage collection' }).click();
  await expect(page.getByText('Garbage collection queued')).toBeVisible();
});
