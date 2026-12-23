import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, openRow } from './support/phase1';
import { apiFromPage, assignToTemplate, createHold, createSchedule, declareRecord, documentIdOf, expectDeleteBlocked, openInvoicesFolder, openRecordsTab, releaseHold } from './support/phase14';

/**
 * Phase 14 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase14`): rita creates INV-7Y with the impact preview and assigns it to
 * the Invoice template, declares an invoice a record (Check out disabled with "Record: content frozen"), holds Finance / Invoices 2026
 * ("Case 2026-17"), and alice sees Delete disabled with "Under legal hold: Case 2026-17" while the API answers 409 LEGAL_HOLD_ACTIVE.
 * The real stack is `pnpm demo:verify 14`. axe runs on every new screen.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase14');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('the four steps of the Phase 14 demo script', async ({ page }) => {
  test.setTimeout(120_000);
  await signInAs(page, 'Rita Records');
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Legal holds' })).toBeVisible();

  // 1. INV-7Y with the impact preview.
  await createSchedule(page, 'INV-7Y');
  await expectNoAxeViolations(page, 'retention list');
  const affected = await assignToTemplate(page, 'INV-7Y', 'Invoice');
  expect(affected).toBeGreaterThan(10);

  // 2. Records tab: due date 7 years after creation; declare; Check out disabled with the reason.
  await openRecordsTab(page, 'INV-5002.pdf');
  const tab = page.getByTestId('records-tab');
  await expect(tab.getByText('INV-7Y', { exact: true })).toBeVisible();
  await expect(tab.getByText(/Template Invoice/)).toBeVisible();
  await expect(page.getByTestId('records-due')).toContainText('2033');
  await expectNoAxeViolations(page, 'records tab');
  await declareRecord(page);
  await expect(tab.getByText('Not a record')).toHaveCount(0);
  const checkOut = page.getByRole('button', { name: 'Check out' });
  await expect(checkOut).toBeDisabled();
  await expect(checkOut).toHaveAccessibleDescription(/Record: content frozen/);
  await page.getByRole('tab', { name: 'Metadata' }).click();
  await expect(page.getByTestId('metadata-edit-reason')).toHaveText('Record: content frozen');
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  await expectNoAxeViolations(page, 'a record in the viewer');

  // 3. The hold on Finance / Invoices 2026.
  await createHold(page, 'Case 2026-17', ['Acme Corp', 'Finance', 'Invoices 2026']);
  await expect(page.getByRole('row').filter({ hasText: 'Case 2026-17' }).getByTestId('hold-count')).toHaveText(/^\d+$/);
  await expectNoAxeViolations(page, 'legal holds list');

  // 4. alice cannot delete a held invoice.
  await page.getByRole('button', { name: /^Rita Records ?, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await signInAs(page, 'Alice Martin');
  await openInvoicesFolder(page);
  await expect(grid(page, 'Invoices 2026').getByText('Legal hold').first()).toBeVisible();
  await expectDeleteBlocked(page, 'INV-5004.pdf', /^Under legal hold: Case 2026-17$/);
  await openRow(page, 'Invoices 2026', 'INV-5004.pdf');
  await expect(page).toHaveURL(/\/documents\//);
  const id = documentIdOf(page);
  const res = await apiFromPage(page, 'DELETE', `/api/v1/documents/${id}`);
  expect(res.status).toBe(409);
  expect(res.json?.code).toBe('LEGAL_HOLD_ACTIVE');
  expect(res.json?.holds?.map((h) => h.name)).toContain('Case 2026-17');

  // Release (rita): alice can delete again.
  await page.getByRole('button', { name: /^Alice Martin ?, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await signInAs(page, 'Rita Records');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Legal holds' }).click();
  await releaseHold(page, 'Case 2026-17', 'Case closed');
});
