import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, openRow } from './support/phase1';
import {
  addTag,
  chooseTemplate,
  createInvoiceTemplate,
  editAmount,
  expectHistory,
  fillInvoice,
  linkDocument,
  openMetadataTab,
  saveIntoConflict,
} from './support/phase4';

/**
 * Phase 4 journey on the mock build (VITE_MOCK=1, MSW in the browser, `dms.mock.sample=phase4` seed: Phase 3 data
 * plus scan-receipt.png in HR, tags q3 / q4 / paid / unpaid / urgent and a "Contract" template; no "Invoice"):
 * the demo script's five steps (MASTER_PLAN Phase 4). axe runs on every new route and dialog.
 *
 * Step 3's "second tab" saves through the API from the same page: each mock tab keeps its own in-memory data, so
 * two real tabs would not see each other's writes (the real-stack demo spec uses two tabs).
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const INVOICE = 'INV-4471.pdf';

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase4');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

/** In-page API call (same origin, CSRF cookie): goes through this tab's MSW worker. */
async function apiCall(page: Page, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return page.evaluate(
    async ({ method, path, body, headers }) => {
      const csrf = /(?:^|; )dms_csrf=([^;]*)/.exec(document.cookie)?.[1];
      const res = await fetch(path, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, etag: res.headers.get('ETag'), json: (await res.json().catch(() => null)) as unknown };
    },
    { method, path, body, headers },
  );
}

test('Phase 4 journey on mocks: template admin, metadata with validation, conflict, tags, links, history', async ({ page }) => {
  test.setTimeout(180_000);

  // Step 1: admin builds "Invoice", moves Amount above Date with the keyboard, saves, previews.
  await signInAs(page, 'Ada Admin');
  await createInvoiceTemplate(page, 'Invoice');

  // Step 2: alice picks the template on INV-4471, gets the inline regex error, fixes it and saves.
  await signInAs(page, 'Alice Martin');
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Invoices');
  await openRow(page, 'Invoices', INVOICE);
  await openMetadataTab(page);
  await expectNoAxeViolations(page, 'metadata tab');
  await chooseTemplate(page, 'Invoice');
  await fillInvoice(page, '1240.00');

  // Step 3: this tab starts editing; "another tab" saves amount 1300 meanwhile; saving here → reload / compare.
  await editAmount(page, '1500');
  const docId = new URL(page.url()).pathname.split('/').pop()!;
  const current = await apiCall(page, 'GET', `/api/v1/documents/${docId}/metadata`);
  const values = (current.json as { values: Record<string, unknown> }).values;
  const other = await apiCall(page, 'PUT', `/api/v1/documents/${docId}/metadata`, { values: { ...values, amount: { amount: '1300.00', currency: 'EUR' } } }, { 'If-Match': current.etag! });
  expect(other.status, 'the other tab saves').toBe(200);
  await saveIntoConflict(page, /1,300\.00/, /1,500\.00/);

  // Step 4: tags (q4 and paid are suggested from the existing tags) and a link to scan-receipt.png.
  await addTag(page, 'q4');
  await addTag(page, 'paid');
  await linkDocument(page, 'receipt', 'scan-receipt.png');
  await expectNoAxeViolations(page, 'metadata tab with tags and links');

  // Step 5: History.
  await expectHistory(page, 'Alice Martin', [
    { action: 'Template changed' },
    { action: 'Fields changed', change: /INV-4471/ },
    { action: 'Tags changed', change: /paid/ },
    { action: 'Link added', change: /scan-receipt\.png/ },
  ]);
  // The other tab's save is in the history too (before → after amounts).
  await expect(page.getByTestId('history-change').filter({ hasText: /1,240\.00.*1,300\.00/ })).toBeVisible();
});

test('without admin.templates the Templates screen is forbidden and hidden from the navigation', async ({ page }) => {
  await page.goto(acme + '/admin/templates');
  await expect(page.getByRole('heading', { level: 1, name: 'You do not have access' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Templates' })).toHaveCount(0);
});

test('a saved template shows its locked fields (D-21) in the field dialog', async ({ page }) => {
  await signInAs(page, 'Ada Admin');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Templates' }).click();
  await page.getByRole('link', { name: 'Contract' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Template “Contract”' })).toBeVisible();
  await expect(page.getByText('Changes are additive')).toBeVisible();
  await page.getByRole('button', { name: 'Edit Kind' }).click();
  const dialog = page.getByRole('dialog', { name: 'Field “Kind”' });
  await expect(dialog.getByText('This field is saved')).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: /^Key/ })).toBeDisabled();
  await expectNoAxeViolations(page, 'field dialog of a saved field');
  // Removing a saved option is refused in the dialog.
  await dialog.getByRole('textbox', { name: /^Options/ }).fill('Employment\nSupplier');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog.getByText('Saved options cannot be removed: Lease.')).toBeVisible();
});
