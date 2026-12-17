import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations, grid, row } from '../support/phase1';
import { dropOnBrowse, expectDrawer } from '../support/phase8';
import { boxCenter, reviewNav } from '../support/phase9';

/**
 * Phase 9 demo script (docs/demo/phase-9.md steps 1 to 5) in a real browser against the running compose stack: `pnpm demo:phase9`, then
 * `pnpm demo:verify 9`. Real OCR, classification, extraction, the review queue (alice uploads, ivan reviews) and the search of the reviewed
 * values. Step 6 (admin rules API) and 7 (isolation) are covered by `tools/demo/phase9-probe.mjs`.
 *
 * Re-runnable: every upload gets a run-stamped copy of the fixture name, and the reviewer picks the item by that name, so documents of earlier
 * runs (still active, or still in the queue) never collide. Credentials: alice, ivan, all with the password `demo` (tools/demo/phase9.mjs).
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const FIXTURES = fileURLToPath(new URL('../../../../tools/demo/fixtures/invoices/', import.meta.url));
const RUN = Date.now().toString(36);
const CLEAN = [1, 2, 3, 4].map((n) => ({ file: `invoice-${n}.png`, name: `Invoice ${n} ${RUN}.png` }));
const DEGRADED = { file: 'invoice-5-degraded.png', name: `Invoice 5 degraded ${RUN}.png` };

const fixture = (file: string, asName: string) => ({ name: asName, mimeType: 'image/png', buffer: readFileSync(FIXTURES + file) });

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.goto(acme + '/');
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
  return { context, page };
}

async function gotoInbox(page: Page) {
  await page.goto(acme + '/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
  await row(grid(page, 'Acme Corp'), 'Finance').getByRole('rowheader').dblclick();
  await row(grid(page, 'Finance'), 'Invoice inbox').getByRole('rowheader').dblclick();
  // The probe that runs before leaves the inbox empty (its documents go to the Trash): an empty folder has no grid.
  await expect(grid(page, 'Invoice inbox').or(page.getByText('This folder is empty'))).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 9 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let ivan: { context: BrowserContext; page: Page };

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
    ivan = await signedIn(browser, 'ivan', /^Ivan Indexer ?, account menu$/);
  });
  test.afterAll(async () => {
    await alice?.context.close();
    await ivan?.context.close();
  });

  test('steps 1 and 2: drop five invoices on Invoice inbox; four are filed, one waits for review', async () => {
    test.setTimeout(480_000);
    const page = alice.page;
    await gotoInbox(page);
    const files = [...CLEAN.map((c) => fixture(c.file, c.name)), fixture(DEGRADED.file, DEGRADED.name)];
    await dropOnBrowse(page, files);
    const dialog = await expectDrawer(page, 'Invoice inbox', files.map((f) => f.name));
    await dialog.getByRole('button', { name: 'Upload 5 files' }).click();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click({ timeout: 60_000 });

    // The degraded one ends in "Needs review"; the clean ones become documents with the Invoice template.
    await expect
      .poll(
        async () => {
          await gotoInbox(page);
          return row(grid(page, 'Invoice inbox'), DEGRADED.name).getByText(/Needs review/).count();
        },
        { timeout: 360_000, intervals: [5000] },
      )
      .toBeGreaterThan(0);

    const clean = CLEAN[0]!;
    await row(grid(page, 'Invoice inbox'), clean.name).getByRole('rowheader').dblclick();
    await page.getByRole('tab', { name: 'Metadata' }).click();
    // The clean invoices may still be in the pipeline when the degraded one reaches review: reload until filed.
    await expect
      .poll(
        async () => {
          await page.reload();
          await page.getByRole('tab', { name: 'Metadata' }).click();
          return page.getByText('Invoice no', { exact: true }).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
        },
        { timeout: 180_000, intervals: [3000] },
      )
      .toBe(true);
    await expect(page.getByText('Invoice', { exact: true }).first()).toBeVisible();
    // Step 2: the Metadata tab shows the extracted values with their source and confidence, as text.
    await expect(page.locator('[data-field="vendor"] dd')).toContainText('Globex SARL');
    for (const key of ['invoice_no', 'vendor', 'date', 'amount']) await expect(page.getByTestId(`field-provenance-${key}`)).toHaveText(/^Source: extraction · confidence \d+%$/);
  });

  test('steps 3 and 4: ivan sees the queue badge, the reason and the focus on Vendor; click-to-capture and Ctrl+Enter resolve the item', async () => {
    test.setTimeout(180_000);
    const page = ivan.page;
    await page.goto(acme + '/');
    await expect(page.getByTestId('nav-badge')).toBeVisible({ timeout: 60_000 });
    await reviewNav(page).click();
    const queue = page.getByRole('grid', { name: 'Review queue' });
    await expect(queue.getByRole('button', { name: `Open ${DEGRADED.name}` })).toBeVisible();
    await expectNoAxeViolations(page, 'review queue');
    await queue.getByRole('button', { name: `Open ${DEGRADED.name}` }).click();

    await expect(page.getByTestId('review-reasons')).toContainText(/Low confidence: vendor \d+%/i);
    const vendor = page.getByTestId('review-field-vendor').getByRole('textbox');
    await expect(vendor).toBeFocused();
    await expect(page.getByTestId('review-page')).toHaveAttribute('data-loaded', 'true');
    // Zoomed to the vendor's box: 150 %, and the box is on screen without scrolling.
    await expect(page.getByTestId('review-workbench').getByText('150%', { exact: true })).toBeVisible();
    await expect(page.getByTestId('field-box-vendor')).toBeInViewport();
    await expectNoAxeViolations(page, 'review workbench');

    // The page is scrolled to the vendor's box; click the vendor name, as the demo script says.
    const c = await boxCenter(page, 'vendor');
    await page.mouse.click(c.x, c.y);
    // A click takes the phrase under it: the whole vendor name, without the label.
    await expect(vendor).toHaveValue('Acme SA');
    await expect(page.getByTestId('review-field-vendor').getByText('Entered by you')).toBeVisible();
    // No draft save here: the captured value and box are the proposal's (only the source changes, to review, on submit).

    await page.keyboard.press('Control+Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Review queue' })).toBeVisible();
    await expect(page.getByRole('grid', { name: 'Review queue' }).or(page.getByText('Nothing to review'))).not.toContainText(DEGRADED.name);
  });

  test('step 5: alice finds the reviewed invoice by amount and vendor', async () => {
    test.setTimeout(180_000);
    const page = alice.page;
    await expect
      .poll(
        async () => {
          await page.goto(`${acme}/search?q=${encodeURIComponent('amount:>1000 vendor:"Acme SA"')}`);
          await expect(page.getByTestId('search-count')).toHaveText(/^[\d,]+ results?$/);
          return page.getByTestId('search-result').filter({ hasText: DEGRADED.name }).count();
        },
        { timeout: 90_000, intervals: [2000] },
      )
      .toBeGreaterThan(0);
  });
});
