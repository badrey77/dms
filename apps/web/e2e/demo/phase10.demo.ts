import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFolder, expectNoAxeViolations, grid, openRow, row } from '../support/phase1';
import { metadataPanel, openMetadataTab } from '../support/phase4';

/**
 * Phase 10 demo script (docs/demo/phase-10.md) in a real browser against the running compose stack: `pnpm demo:phase10`, then
 * `pnpm demo:verify 10`. Step 1: Upload > Import with manifest (dry run with the error of row 57, then the import of 200 documents and the
 * batch view). Step 2: the watched folder splits a scan at its separator sheets (a file is copied into tools/demo/inbox/scanner1, as the
 * demo script says). Step 3: the demo mailbox receives a message (`pnpm demo:send-mail`): the e-mail and its two attachments, linked.
 * Step 4: Admin > Capture sources, and the console's Volumes. The API side of every step is `tools/demo/phase10-probe.mjs`.
 *
 * Re-runnable: the 200 documents go into a run-stamped subfolder of Finance / Bulk import (the manifest's folder column is rewritten), the
 * scan and the mail subject carry the run stamp. Credentials: alice, admin and operator, all with the password `demo`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const platform = `http://platform.localhost:${PORT}`;
const ROOT = fileURLToPath(new URL('../../../../tools/demo/', import.meta.url));
const RUN = Date.now().toString(36);
const BULK_FOLDER = `Run ${RUN}`;
const BATCH_NAME = `Bulk ${RUN}`;
const SCAN = `scan-${RUN}`;
const SUBJECT = `Mail demo ${RUN}`;

const manifestText = readFileSync(ROOT + 'fixtures/bulk/manifest.csv', 'utf8');
const bulkZip = readFileSync(ROOT + 'fixtures/bulk/bulk.zip');
// Run-stamped folder and invoice numbers: the same vendor + invoice number as an earlier run (or the probe's) would send every row to review
// as a possible duplicate (Phase 9) instead of completing.
const withFolder = (csv: string) =>
  csv.replaceAll('/Finance/Bulk import', `/Finance/Bulk import/${BULK_FOLDER}`).replaceAll(',INV-2026-', `,INV-${RUN.toUpperCase()}-`);
const asFile = (name: string, mimeType: string, buffer: Buffer) => ({ name, mimeType, buffer });

async function keycloak(page: Page, username: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await keycloak(page, username);
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
  return { context, page };
}

/** Browse > Finance > <folder>. */
async function gotoFinanceFolder(page: Page, folder: string) {
  await page.goto(acme + '/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', folder);
  await expect(grid(page, folder).or(page.getByText('This folder is empty'))).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 10 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let admin: { context: BrowserContext; page: Page };

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
    admin = await signedIn(browser, 'admin', /^Ada Admin ?, account menu$/);
  });
  test.afterAll(async () => {
    await alice?.context.close();
    await admin?.context.close();
  });

  test('step 1: import with a manifest: the dry run reports row 57, the fixed manifest imports 200 documents', async () => {
    test.setTimeout(600_000);
    const page = alice.page;
    await gotoFinanceFolder(page, 'Bulk import');
    await createFolder(page, 'Bulk import', BULK_FOLDER);

    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    await page.getByRole('button', { name: 'Import with manifest' }).click();
    const dialog = page.getByRole('dialog', { name: 'Import with manifest' });
    await expectNoAxeViolations(page, 'import with manifest');
    await dialog.getByRole('textbox', { name: 'Batch name (optional)' }).fill(BATCH_NAME);
    await dialog.locator('input[type="file"]').first().setInputFiles(asFile('manifest.csv', 'text/csv', Buffer.from(withFolder(manifestText))));
    await dialog.locator('input[type="file"]').last().setInputFiles(asFile('bulk.zip', 'application/zip', bulkZip));
    await dialog.getByRole('button', { name: 'Dry run' }).click();
    await expect(dialog.getByTestId('manifest-errors')).toContainText("row 57: unknown template 'Invoce'");
    await expect(dialog.getByRole('button', { name: 'Import' })).toBeDisabled();
    await expectNoAxeViolations(page, 'dry run with a row error');

    // Fix the row and import (all or nothing).
    await dialog.locator('input[type="file"]').first().setInputFiles(asFile('manifest.csv', 'text/csv', Buffer.from(withFolder(manifestText).replaceAll(',Invoce,', ',invoice,'))));
    await dialog.getByRole('button', { name: 'Dry run' }).click();
    await expect(dialog.getByText(/Dry run passed: all 200 rows are valid/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Import' }).click();

    // The batch view counts up to 200 completed, no failure.
    await expect(page.getByRole('heading', { level: 1, name: BATCH_NAME })).toBeVisible();
    const counts = page.getByTestId('batch-counts');
    await expect(counts).toContainText(/Completed\s*200/, { timeout: 480_000 });
    await expect(counts).toContainText(/Failed\s*0/);
    await expect(page.getByRole('progressbar', { name: 'Progress' })).toContainText('200 of 200 rows finished');
    await expectNoAxeViolations(page, 'batch view');

    // The documents are in the run folder.
    await gotoFinanceFolder(page, 'Bulk import');
    await openRow(page, 'Bulk import', BULK_FOLDER);
    await expect(row(grid(page, BULK_FOLDER), 'inv-001.pdf')).toBeVisible({ timeout: 60_000 });
  });

  test('step 2: a scan dropped in the watched folder is split at its separator sheets into 3 documents', async () => {
    test.setTimeout(240_000);
    const dir = ROOT + 'inbox/scanner1/';
    mkdirSync(dir, { recursive: true });
    copyFileSync(ROOT + 'fixtures/inbox/batch-with-separators.pdf', `${dir}${SCAN}.pdf`);
    const page = alice.page;
    await expect
      .poll(
        async () => {
          await gotoFinanceFolder(page, 'Inbox');
          return page.getByRole('rowheader', { name: new RegExp(`^${SCAN}-[123]\\.pdf$`) }).count();
        },
        { timeout: 150_000, intervals: [5000] },
      )
      .toBe(3);
    // The scanner's file moved out of the watched folder.
    expect(existsSync(`${dir}${SCAN}.pdf`)).toBe(false);
  });

  test('step 3: a mail with two attachments becomes an e-mail document and two linked attachments', async () => {
    test.setTimeout(240_000);
    execFileSync(process.execPath, [ROOT + 'send-mail.mjs', '--subject', SUBJECT], { stdio: 'inherit' });
    const page = alice.page;
    await expect
      .poll(
        async () => {
          await gotoFinanceFolder(page, 'Inbox');
          return page.getByRole('rowheader', { name: `${SUBJECT}.eml` }).count();
        },
        { timeout: 150_000, intervals: [5000] },
      )
      .toBe(1);
    await openRow(page, 'Inbox', `${SUBJECT}.eml`);
    await openMetadataTab(page);
    const panel = metadataPanel(page);
    // Links is a section of Metadata > Details (not a tab).
    const links = panel.getByRole('region', { name: 'Links' }).getByRole('list', { name: 'Links' });
    await expect(links.getByRole('link')).toHaveCount(2, { timeout: 60_000 });
    await expect(links).toContainText('Attachment of');
  });

  test('step 4: Admin > Capture sources shows both sources with their last poll; the console shows the volumes', async ({ browser }) => {
    test.setTimeout(240_000);
    const page = admin.page;
    await page.goto(acme + '/admin/capture-sources');
    await expect(page.getByRole('heading', { level: 1, name: 'Capture sources' })).toBeVisible();
    const sources = page.getByRole('grid', { name: 'Capture sources' });
    await expect(sources.getByRole('row', { name: /Scanner 1/ })).toContainText(/OK /);
    await expect(sources.getByRole('row', { name: /Demo mailbox/ })).toContainText(/OK /);
    await expect(sources.getByRole('row', { name: /Scanner 1/ })).toContainText('Watched folder');
    await expectNoAxeViolations(page, 'capture sources');
    await page.getByTestId('maintenance').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('maintenance')).toContainText('Garbage collection');

    // The operator's console: Volumes with capacity and object counts per volume and tenant.
    const context = await browser.newContext();
    try {
      const op = await context.newPage();
      await op.goto(platform + '/');
      await op.getByRole('button', { name: 'Sign in' }).click();
      await expect(op).toHaveURL(/\/realms\/platform\//);
      await keycloak(op, 'operator');
      await op.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Volumes' }).click();
      await expect(op.getByRole('heading', { level: 1, name: 'Volumes' })).toBeVisible();
      const volumes = op.getByRole('grid', { name: 'Volumes' });
      await expect(volumes.getByRole('row').nth(1)).toContainText(/\d+ objects?|\d/);
      await expect(op.getByRole('grid', { name: 'Usage per tenant' }).getByRole('row', { name: /acme/ }).first()).toBeVisible();
      await expectNoAxeViolations(op, 'console volumes');
    } finally {
      await context.close();
    }
  });
});
