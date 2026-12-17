import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations, grid, row } from '../support/phase1';
import { chooseOcrLanguage, dropOnBrowse, expectDrawer, openTextView, stageItem } from '../support/phase8';

/**
 * Phase 8 demo script (docs/demo/phase-8.md, steps 1, 2, 3, 4, 6 and 7; step 5, the network drop, stays manual) in a real
 * browser against the running compose stack: `pnpm demo:phase8`, then `pnpm demo:verify 8`. Nothing is mocked: Gotenberg,
 * Tesseract (English and Arabic), the SSE stream through the edge, the Arabic search normalization.
 *
 * Re-runnable: every upload gets a run-stamped copy of the fixture name, so documents from earlier runs never collide.
 * Step 6 breaks OCR with `tools/demo/sidecar-fault.mjs` and always repairs it in `afterAll`, whatever happens.
 * Not run by the UI stream (the demo stack belongs to the user); it is type-checked and lint-clean only.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const FIXTURES = fileURLToPath(new URL('../../../../tools/demo/fixtures/', import.meta.url));
const FAULT = fileURLToPath(new URL('../../../../tools/demo/sidecar-fault.mjs', import.meta.url));
const RUN = Date.now().toString(36);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const fixture = (file: string, asName: string, mimeType: string) => ({ name: asName, mimeType, buffer: readFileSync(FIXTURES + file) });
const fault = (action: 'break' | 'fix') => execFileSync(process.execPath, [FAULT, action], { stdio: 'pipe' });

async function keycloakSignIn(page: Page, username: string, displayName: RegExp) {
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.goto(acme + '/');
  await keycloakSignIn(page, username, displayName);
  return { context, page };
}

async function gotoFinance(page: Page) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
  await row(grid(page, 'Acme Corp'), 'Finance').getByRole('rowheader').dblclick();
  await expect(grid(page, 'Finance')).toBeVisible();
}

/** Drops files on Finance, optionally picks an OCR language, uploads and waits until the drawer reports the outcome. */
async function dropAndUpload(page: Page, files: ReturnType<typeof fixture>[], ocrLanguage?: string, expectSummary = /^Finished: \d+ added, 0 failed\.$/) {
  await gotoFinance(page);
  await dropOnBrowse(page, files);
  const dialog = await expectDrawer(page, 'Finance', files.map((f) => f.name));
  if (ocrLanguage) await chooseOcrLanguage(page, dialog, ocrLanguage);
  await dialog.getByRole('button', { name: new RegExp(`^Upload ${files.length} files?$`) }).click();
  await expect(dialog.getByRole('status')).toHaveText(expectSummary, { timeout: 240_000 });
  await dialog.getByRole('button', { name: 'Close' }).click();
  return dialog;
}

const myImports = async (page: Page) => {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My imports' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'My imports' })).toBeVisible();
};

async function searchFor(page: Page, q: string, docName: string) {
  await expect
    .poll(
      async () => {
        await page.goto(`${acme}/search?q=${encodeURIComponent(q)}`);
        // The status is there from the start ("Searching…"); wait for the count, or the poll reads an empty page.
        await expect(page.getByTestId('search-count')).toHaveText(/^[\d,]+ results?$/);
        return page.getByTestId('search-result').filter({ hasText: docName }).count();
      },
      { timeout: 90_000, intervals: [2000] },
    )
    .toBeGreaterThan(0);
  return page.getByTestId('search-result').filter({ hasText: docName });
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 8 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let admin: { context: BrowserContext; page: Page };
  const contract = `Service agreement ${RUN}.tif`;
  const memo = `Memo ${RUN}.docx`;
  const letter = `Arabic letter ${RUN}.tif`;
  const broken = `Lease scan ${RUN}.tif`;

  test.beforeAll(async ({ browser }) => {
    fault('fix'); // a failed earlier run must not leave OCR broken
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
    admin = await signedIn(browser, 'admin', /, account menu$/);
  });

  test.afterAll(async () => {
    try {
      fault('fix');
    } finally {
      await alice?.context.close();
      await admin?.context.close();
    }
  });

  test('steps 1 and 2: drop a scan and a Word file on Finance; My imports shows the stages live', async () => {
    const page = alice.page;
    await gotoFinance(page);
    await dropOnBrowse(page, [fixture('scan-contract-300dpi.tif', contract, 'image/tiff'), fixture('memo.docx', memo, DOCX)]);
    const dialog = await expectDrawer(page, 'Finance', [contract, memo]);
    await expectNoAxeViolations(page, 'upload drawer with files');
    await dialog.getByRole('button', { name: 'Upload 2 files' }).click();
    // "Stop and close" would cancel the transfers: close once the files are sent (the jobs then run on their own).
    await dialog.getByRole('button', { name: 'Close', exact: true }).click({ timeout: 60_000 });

    await myImports(page);
    // Live, without reloading: the OCR stage of the scan goes through "in progress" to "done"; the Word file skips OCR.
    await expect(stageItem(page, contract, 'normalize')).toContainText(/normalize: (in progress|done)/);
    await expect(stageItem(page, contract, 'OCR')).toContainText('OCR: done', { timeout: 240_000 });
    await expect(stageItem(page, memo, 'OCR')).toContainText('OCR: skipped', { timeout: 240_000 });
    await expect(page.getByRole('row').filter({ has: page.getByText(contract, { exact: true }) })).toContainText('Added', { timeout: 60_000 });
    await expectNoAxeViolations(page, 'My imports');
  });

  test('step 3: the scanned contract has OCR text with confidence, and its phrase is found by search', async () => {
    test.setTimeout(180_000); // indexing follows OCR; the search poll alone may take 90 s
    const page = alice.page;
    await myImports(page);
    await page.getByRole('link', { name: contract }).click();
    await expect(page.getByRole('heading', { level: 1, name: contract })).toBeVisible();
    const text = await openTextView(page, contract);
    await expect(text.getByTestId('ocr-info')).toContainText(/Text read by OCR \(.+\), confidence \d+%/, { timeout: 60_000 });
    await expect(text.getByText(/Northwind Logistics/).first()).toBeVisible();
    await expectNoAxeViolations(page, 'Text view with OCR');
    const hit = await searchFor(page, 'Northwind Logistics', contract);
    await expect(hit.locator('mark').first()).toBeVisible();
  });

  test('step 4: memo.docx shows rendered pages and its original downloads as .docx', async () => {
    const page = alice.page;
    await myImports(page);
    await page.getByRole('link', { name: memo }).click();
    await expect(page.getByRole('heading', { level: 1, name: memo })).toBeVisible();
    await expect(page.getByRole('region', { name: /^Pages of / }).getByRole('img').first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: /^Download/ }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: /Original/ }).click();
    expect((await download).suggestedFilename()).toMatch(/\.docx$/);
  });

  test('step 5: a 1 GB upload pauses while the browser is offline and resumes from where it stopped', async () => {
    const big = FIXTURES + 'big-1gb.pdf';
    test.skip(!existsSync(big), 'big-1gb.pdf missing: pnpm demo:fixtures:phase8');
    test.setTimeout(300_000);
    const page = alice.page;
    await gotoFinance(page);
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Upload to Finance' });
    const chooser = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'Choose files…' }).click();
    await (await chooser).setFiles(big);
    await dialog.getByRole('button', { name: 'Upload 1 file' }).click();
    const item = dialog.getByTestId('upload-row').filter({ hasText: 'big-1gb.pdf' });
    const percent = async () => Number(/(\d+)%/.exec(await item.innerText())?.[1] ?? -1);
    await expect.poll(percent, { timeout: 120_000 }).toBeGreaterThanOrEqual(5);

    // "Wi-Fi off" for 10 s: the drawer says so and the transfer pauses.
    await alice.context.setOffline(true);
    await expect(dialog.getByText(/^You are offline\./)).toBeVisible();
    await expect(item).toContainText(/(Paused|Reconnecting), \d+% sent/, { timeout: 30_000 });
    const pausedAt = await percent();
    await page.waitForTimeout(10_000);
    expect(await percent(), 'no progress while offline').toBeLessThanOrEqual(pausedAt);

    // Back online: the parts already sent are kept (multipart), so progress goes on from about where it stopped.
    await alice.context.setOffline(false);
    await expect(item).toContainText(/Uploading \d+%/, { timeout: 60_000 });
    // One 16 MB part in flight (1.6 % of 1 GB) may be sent again; never a restart from 0.
    expect(await percent(), `resumed near ${pausedAt}%`).toBeGreaterThanOrEqual(pausedAt - 2);
    await expect.poll(percent, { timeout: 120_000 }).toBeGreaterThanOrEqual(pausedAt + 5);

    // Not kept: 1 GB per run would fill the demo bucket. "Stop and close" cancels the transfer.
    await dialog.getByRole('button', { name: 'Stop and close' }).click();
    await expect(dialog).toBeHidden();
  });

  test('step 6: OCR down, the scan fails at ocr; Admin → Pipeline → Retry from ocr completes it', async () => {
    test.setTimeout(420_000);
    fault('break');
    await dropAndUpload(alice.page, [fixture('scan-contract-300dpi.tif', broken, 'image/tiff')], undefined, /^Finished: 0 added, 1 failed\.$/);

    const page = admin.page;
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Pipeline' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Pipeline' })).toBeVisible();
    await expectNoAxeViolations(page, 'admin pipeline');
    const jobs = page.getByRole('grid', { name: 'Jobs' });
    const failed = row(jobs, broken);
    await expect(failed).toContainText(/Failed at OCR/, { timeout: 120_000 });

    fault('fix');
    await failed.getByRole('button', { name: `Retry ${broken}` }).click();
    await expect(page.getByRole('menuitem', { name: 'Retry from OCR' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Retry from OCR' }).click();
    await expect(row(jobs, broken)).toHaveCount(0, { timeout: 30_000 });

    // It completes without running normalize again: the first run of normalize is the only one.
    await page.getByRole('button', { name: /Status$/ }).click();
    await page.getByRole('option', { name: 'Completed' }).click();
    await expect(row(jobs, broken)).toContainText(/OCR: done/, { timeout: 240_000 });
    await expect(row(jobs, broken)).toContainText(/normalize: done/);
  });

  test('step 7: an Arabic scan reads right to left with confidence and is found with and without diacritics', async () => {
    test.setTimeout(420_000);
    const page = alice.page;
    await dropAndUpload(page, [fixture('scan-arabic-letter.tif', letter, 'image/tiff')], 'Auto');
    await myImports(page);
    await expect(stageItem(page, letter, 'OCR')).toContainText('OCR: done', { timeout: 240_000 });
    await page.getByRole('link', { name: letter }).click();
    const text = await openTextView(page, letter);
    await expect(text.getByTestId('ocr-info')).toContainText(/confidence \d+%/, { timeout: 60_000 });
    await expect(text.locator('[data-source="ocr"]')).toHaveAttribute('dir', 'rtl');
    await expect(text.getByText(/عرض أسعار/).first()).toBeVisible();
    await expectNoAxeViolations(page, 'Arabic Text view');

    for (const q of ['عرض أسعار', 'أَسْعَار', 'اسعار']) {
      const hit = await searchFor(page, q, letter);
      const snippet = hit.locator('bdi[dir="auto"]').filter({ has: page.locator('mark') }).first();
      await expect(snippet).toBeVisible();
      expect(await snippet.evaluate((el) => getComputedStyle(el).direction), `snippet of "${q}" reads right to left`).toBe('rtl');
    }
    await expectNoAxeViolations(page, 'search results with an Arabic snippet');
  });
});
