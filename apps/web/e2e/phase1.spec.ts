import { expect, test } from '@playwright/test';
import {
  activityActions,
  checkInNewVersion,
  createFolder,
  expectNoAxeViolations,
  exerciseViewer,
  gotoBrowse,
  grid,
  inOrder,
  openRow,
  renameWithF2,
  row,
  uploadThroughDialog,
} from './support/phase1';

/**
 * Phase 1 journey on the mock build (VITE_MOCK=1, MSW in the browser): the same steps as the real-stack demo
 * (`e2e/demo/phase1.demo.ts`) except the second user (mocks have one user per tenant) and reload (mock data lives
 * in the page). Files are generated in memory.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const pdf = (name: string) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7 mock') });
const png = (name: string) => ({ name, mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });

test('Phase 1 journey on mocks: folders, upload, viewer, check-out/in, versions, activity, rename, malware', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(acme + '/');
  await gotoBrowse(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Acme Corp' })).toBeVisible();

  // Step 2: folders.
  await createFolder(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Acme Corp', 'Finance');
  await expect(page.getByRole('heading', { level: 1, name: 'Finance' })).toBeVisible();
  await createFolder(page, 'Finance', 'Invoices 2026');
  await openRow(page, 'Finance', 'Invoices 2026');
  await expect(page.getByRole('heading', { level: 1, name: 'Invoices 2026' })).toBeVisible();
  await expect(page).toHaveURL(/\/browse\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('treegrid', { name: 'Folder tree' }).getByText('Invoices 2026')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Folder path' })).toContainText('Finance');
  await expectNoAxeViolations(page, 'empty folder');

  // Step 3: upload two files; Processing badges, then thumbnails and no badge.
  const dialog = await uploadThroughDialog(page, 'Invoices 2026', [pdf('invoice-acme.pdf'), png('scan-receipt.png')], /Finished: 2 added, 0 failed\./);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const g = grid(page, 'Invoices 2026');
  await expect(g.getByText('Processing')).toHaveCount(0, { timeout: 20_000 });
  await expect(g.getByTestId('row-thumbnail')).toHaveCount(2);
  await expectNoAxeViolations(page, 'folder with documents');

  // Step 4: viewer.
  await openRow(page, 'Invoices 2026', 'invoice-acme.pdf');
  await expect(page.getByRole('heading', { level: 1, name: 'invoice-acme.pdf' })).toBeVisible();
  await exerciseViewer(page, 3);

  // Step 5: check out.
  await page.getByRole('button', { name: 'Check out' }).click();
  await expect(page.getByText('Checked out by you', { exact: true }).first()).toBeVisible();
  await expectNoAxeViolations(page, 'checked out');

  // Step 6: check in v2.
  await checkInNewVersion(page, 'invoice-acme.pdf', pdf('invoice-acme-v2.pdf'), 'corrected total', 2);

  // Step 7: versions; view v1.
  await page.getByRole('tab', { name: 'Versions' }).click();
  const versions = page.getByRole('list', { name: 'Versions' });
  await expect(versions.getByTestId('version-row')).toHaveCount(2);
  await expect(versions.getByTestId('version-row').first()).toContainText('corrected total');
  await expectNoAxeViolations(page, 'versions tab');
  await page.getByRole('link', { name: /^v1 ?, view this version$/ }).click();
  await expect(page.getByText('Viewing v1, not current')).toBeVisible();
  await expect(page.getByRole('region', { name: /^Pages of / })).toHaveAttribute('data-version', '1');
  await expectNoAxeViolations(page, 'old version');

  // Step 8: activity, newest first.
  const actions = await activityActions(page);
  // Views are deduplicated per user and version (D-11), so re-viewing v1 right away may add no entry.
  expect(actions[0]).toBe('Viewed');
  expect(inOrder(actions, ['Checked in', 'Checked out', 'Viewed', 'Created']), actions.join(', ')).toBe(true);

  // Step 9: rename with F2.
  await page.getByRole('link', { name: 'Back to folder' }).click();
  const rename = await renameWithF2(page, 'Invoices 2026', 'invoice-acme.pdf', 'ACME INV-4471');
  await rename.getByRole('textbox', { name: 'New name' }).press('Enter');
  await expect(row(g, 'ACME INV-4471')).toBeVisible();

  // Step 10: malware.
  const eicar = await uploadThroughDialog(page, 'Invoices 2026', [pdf('eicar.pdf')], /Finished: 0 added, 1 failed\./);
  await expect(eicar.getByText('Failed: malware detected')).toBeVisible();
  await expectNoAxeViolations(page, 'upload failed');
  await eicar.getByRole('button', { name: 'Close' }).click();
  await expect(row(g, 'eicar.pdf')).toHaveCount(0);
});
