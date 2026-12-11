import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, grid, openRow } from './support/phase1';
import {
  chooseCompact,
  downloadOriginal,
  expectHome,
  expectPageRendered,
  firstRowHeight,
  pagesRegion,
  restoreV1,
  smoothScrollTo,
  textRegion,
  textViewAndFind,
} from './support/phase3';

/**
 * Phase 3 journey on the mock build (VITE_MOCK=1, MSW in the browser, `dms.mock.sample=phase3` seed): the demo
 * script's steps 2–7 (MASTER_PLAN Phase 3). The mocks serve real PDFs (Courier text, exact text-layer boxes) with
 * Range support, so pdf.js renders genuine pages. axe runs on every new route, view and dialog.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const REPORT = 'Annual report.pdf';
const INVOICE = 'INV-4471.pdf';

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase3');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signOutAndIn(page: Page, displayName: string) {
  await page.getByRole('button', { name: /, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('Phase 3 journey on mocks: pdf.js viewer, text and find, download, restore, home, preferences', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto(acme + '/');
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');

  // Step 2: page 1 of the 120-page report in < 1.5 s (pdf.js, range requests); smooth scroll to page 100.
  const start = Date.now();
  await openRow(page, 'Finance', REPORT);
  await expectPageRendered(page, REPORT, 1, 120);
  const firstPageMs = Date.now() - start;
  console.log(`first page rendered in ${firstPageMs} ms`);
  expect(firstPageMs).toBeLessThan(1500);
  await expect(pagesRegion(page, REPORT)).toHaveAttribute('data-render-mode', 'pdf');
  await expect(page.getByTestId('page-indicator')).toHaveText('Page 1 of 120');
  await expectNoAxeViolations(page, 'viewer, PDF pages');
  await smoothScrollTo(page, REPORT, 100, 120);
  await page.getByRole('button', { name: 'Page 1', exact: true }).click();

  // Step 3: Text view, Both, find "revenue".
  await textViewAndFind(page, REPORT, 'revenue', /Group revenue rose to 412 million/);
  // The word overlay makes the page text selectable too.
  await expect(pagesRegion(page, REPORT).getByTestId('word-layer').first()).toBeAttached();

  // Step 4: Download ▾ → Original.
  await downloadOriginal(page);

  // Step 5: INV-4471 → Versions → v1 → Restore as new version → v3, with v1's content.
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Invoices');
  await openRow(page, 'Invoices', INVOICE);
  await expect(page.getByTestId('current-version')).toHaveText('v2');
  await restoreV1(page, 3);
  await page.getByRole('radio', { name: 'Text', exact: true }).click();
  await expect(textRegion(page, INVOICE).getByText('content revision 1').first()).toBeVisible();
  await expect(textRegion(page, INVOICE).getByText(/1 240,00 EUR/)).toBeVisible();

  // Step 6: check out Budget-2027.pdf, then Home.
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Budget-2027.pdf');
  await page.getByRole('button', { name: 'Check out' }).click();
  await expect(page.getByRole('button', { name: 'Check in…' })).toBeVisible();
  await expectHome(page, [REPORT, INVOICE], 'Budget-2027.pdf');

  // Step 7: Preferences → Compact: rows shrink without a reload; it persists after sign-out / sign-in.
  await gotoBrowse(page);
  const before = await firstRowHeight(page, 'Contents of Acme Corp');
  await chooseCompact(page);
  await gotoBrowse(page);
  const after = await firstRowHeight(page, 'Contents of Acme Corp');
  // Row 40 → 32 px (the 1 px row border is in both).
  expect(before - after).toBeGreaterThanOrEqual(7); // 8 px, give or take sub-pixel rounding
  // Drop the local copy so the value must come back from the server (GET /me/preferences).
  await page.evaluate(() => localStorage.removeItem('dms.preferences'));
  await signOutAndIn(page, 'Alice Martin');
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await gotoBrowse(page);
  expect(await firstRowHeight(page, 'Contents of Acme Corp')).toBe(after);
});

test('when pdf.js cannot load the file, the viewer falls back to the server page images', async ({ page, context }) => {
  // Service-worker (MSW) responses bypass page.route, so the mocks have a knob for an unavailable original.
  await context.addInitScript(() => localStorage.setItem('dms.mock.contentFails', '1'));
  await page.goto(acme + '/browse');
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Invoices');
  await openRow(page, 'Invoices', 'INV-4471.pdf');
  await expect(pagesRegion(page, 'INV-4471.pdf')).toHaveAttribute('data-render-mode', 'image', { timeout: 15_000 });
  await expectPageRendered(page, 'INV-4471.pdf', 1, 3);
  await expect(grid(page, 'Invoices')).toHaveCount(0);
});
