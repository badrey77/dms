import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
} from '../support/phase1';

/**
 * Phase 1 demo script (MASTER_PLAN, Phase 1, steps 2–10) in a real browser against the running compose stack:
 * `pnpm demo:phase1`, then `pnpm demo:verify 1`. Nothing is mocked: Keycloak, BFF, API, uploads to MinIO,
 * the ingest pipeline (scan, register, normalize, file) and the sidecar renderer.
 *
 * Each user signs in once through the acme Keycloak realm; the session is saved as a Playwright `storageState`
 * per user (test-results-demo/.auth/<user>.json) and reused by that user's browser context.
 * Expects a freshly reset stack (folder and document names are fixed by the script).
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const fixture = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/fixtures/${name}`, import.meta.url));
const authDir = fileURLToPath(new URL('../../test-results-demo/.auth/', import.meta.url));
const statePath = (user: string) => `${authDir}${user}.json`;

/** Pipeline budget: the demo promises "within about 10 s"; allow slack for a cold stack. */
const PIPELINE_MS = 45_000;

async function keycloakSignIn(page: Page, username: string, password: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

/** Signs `user` in through the acme realm once and stores the session (storageState per user). */
async function saveSession(browser: Browser, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await keycloakSignIn(page, user, 'demo');
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
  await context.storageState({ path: statePath(user) });
  await context.close();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 1 demo', () => {
  let alice: BrowserContext;
  let bob: BrowserContext;
  let a: Page; // alice's page, kept across steps like a person following the script
  let b: Page; // bob's page (step 5 private window)
  let documentUrl = '';
  let folderUrl = '';

  test.beforeAll(async ({ browser }) => {
    mkdirSync(authDir, { recursive: true });
    await saveSession(browser, 'alice');
    await saveSession(browser, 'bob');
    alice = await browser.newContext({ storageState: statePath('alice') });
    bob = await browser.newContext({ storageState: statePath('bob') });
    a = await alice.newPage();
    b = await bob.newPage();
  });

  test.afterAll(async () => {
    await alice?.close();
    await bob?.close();
  });

  test('step 2: New folder "Finance", then "Invoices 2026"; URL /browse/<id>; reload keeps the view', async () => {
    await a.goto(acme + '/');
    await expect(a.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
    await gotoBrowse(a);
    await expect(a.getByRole('heading', { level: 1, name: 'Acme Corp' })).toBeVisible();
    await expectNoAxeViolations(a, 'browse root');

    await createFolder(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Acme Corp', 'Finance');
    await expect(a.getByRole('heading', { level: 1, name: 'Finance' })).toBeVisible();
    await createFolder(a, 'Finance', 'Invoices 2026');
    await openRow(a, 'Finance', 'Invoices 2026');
    await expect(a.getByRole('heading', { level: 1, name: 'Invoices 2026' })).toBeVisible();
    await expect(a).toHaveURL(/\/browse\/[0-9a-f-]{36}$/);
    await expect(a.getByRole('navigation', { name: 'Folder path' })).toContainText('Finance');
    await expect(a.getByRole('treegrid', { name: 'Folder tree' }).getByText('Invoices 2026')).toBeVisible();
    folderUrl = a.url();

    await a.reload();
    await expect(a.getByRole('heading', { level: 1, name: 'Invoices 2026' })).toBeVisible();
    await expect(a.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
    await expectNoAxeViolations(a, 'empty folder');
  });

  test('step 3: upload invoice-acme.pdf and scan-receipt.png; "Processing", then thumbnails and no badge', async () => {
    test.setTimeout(120_000);
    const dialog = await uploadThroughDialog(
      a,
      'Invoices 2026',
      [fixture('invoice-acme.pdf'), fixture('scan-receipt.png')],
      /Finished: 2 added, 0 failed\./,
    );
    await dialog.getByRole('button', { name: 'Close' }).click();
    const g = grid(a, 'Invoices 2026');
    await expect(row(g, 'invoice-acme.pdf')).toBeVisible();
    await expect(row(g, 'scan-receipt.png')).toBeVisible();
    await expect(g.getByText('Processing', { exact: true })).toHaveCount(0, { timeout: PIPELINE_MS });
    await expect(g.getByTestId('row-thumbnail')).toHaveCount(2);
    await expectNoAxeViolations(a, 'folder with documents');
  });

  test('step 4: the viewer shows "Page 1 of 3"; zoom, next page, thumbnail rail', async () => {
    await openRow(a, 'Invoices 2026', 'invoice-acme.pdf');
    await expect(a.getByRole('heading', { level: 1, name: 'invoice-acme.pdf' })).toBeVisible();
    await exerciseViewer(a, 3);
    documentUrl = a.url().split('?')[0]!;
  });

  test('step 5: check out; bob sees "Checked out by Alice Martin" with edits disabled and the reason', async () => {
    await a.getByRole('button', { name: 'Check out' }).click();
    await expect(a.getByText('Checked out by you', { exact: true }).first()).toBeVisible();
    await expectNoAxeViolations(a, 'checked out by me');

    await b.goto(documentUrl);
    await expect(b.getByRole('heading', { level: 1, name: 'invoice-acme.pdf' })).toBeVisible();
    await expect(b.getByText('Checked out by Alice Martin', { exact: true }).first()).toBeVisible();
    const checkout = b.getByRole('button', { name: 'Check out' });
    await expect(checkout).toBeDisabled();
    await expect(checkout).toHaveAccessibleDescription(/cannot check it out or add a version until it is checked in/);
    await expect(b.getByRole('button', { name: 'Check in…' })).toHaveCount(0);
    await expectNoAxeViolations(b, 'checked out by someone else');
  });

  test('step 6: check in invoice-acme-v2.pdf with "corrected total"; "Processing new version…", then v2 and no lock', async () => {
    test.setTimeout(120_000);
    await checkInNewVersion(a, 'invoice-acme.pdf', fixture('invoice-acme-v2.pdf'), 'corrected total', 2);
  });

  test('step 7: Versions shows v2 (yours, "corrected total") and v1; v1 shows "Viewing v1, not current"', async () => {
    await a.getByRole('tab', { name: 'Versions' }).click();
    const rows = a.getByRole('list', { name: 'Versions' }).getByTestId('version-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('v2');
    await expect(rows.nth(0)).toContainText('Alice Martin');
    await expect(rows.nth(0)).toContainText('corrected total');
    await expect(rows.nth(1)).toContainText('v1');
    await expectNoAxeViolations(a, 'versions tab');

    await a.getByRole('link', { name: /^v1 ?, view this version$/ }).click();
    await expect(a.getByText('Viewing v1, not current')).toBeVisible();
    const first = a.getByRole('img', { name: /^Page 1 of 3,/ });
    await expect(a.getByRole('region', { name: /^Pages of / })).toHaveAttribute('data-version', '1');
    // pdf.js canvas (Phase 3) or page image (fallback): either way the page has pixels.
    await expect
      .poll(() =>
        first.evaluate((el) =>
          el instanceof HTMLImageElement ? el.complete && el.naturalWidth > 0 : (el as HTMLElement).dataset.rendered === 'true',
        ),
      )
      .toBe(true);
    await expectNoAxeViolations(a, 'old version');
  });

  test('step 8: Activity, newest first: viewed v1, checked in v2, checked out, viewed, created', async () => {
    const actions = await activityActions(a);
    // Server-side action names may map to "Uploaded" for the creation entry.
    const normalized = actions.map((x) => (x === 'Uploaded' ? 'Created' : x));
    expect(normalized[0], actions.join(', ')).toBe('Viewed');
    expect(inOrder(normalized, ['Viewed', 'Checked in', 'Checked out', 'Viewed', 'Created']), actions.join(', ')).toBe(true);
    const rows = a.getByTestId('activity-row');
    await expect(rows.first()).toContainText('Alice Martin');
    await expect(rows.first().locator('time')).toHaveCount(1);
  });

  test('step 9: F2 rename to "ACME INV-4471"; a concurrent rename in bob\'s window shows "This item changed, reload?"', async () => {
    // Bob opens the folder and starts renaming (he has the current ETag)…
    await b.goto(folderUrl);
    const bobDialog = await renameWithF2(b, 'Invoices 2026', 'invoice-acme.pdf', 'INV bob');

    // …alice renames first…
    await a.goto(folderUrl);
    const aliceDialog = await renameWithF2(a, 'Invoices 2026', 'invoice-acme.pdf', 'ACME INV-4471');
    await expectNoAxeViolations(a, 'rename dialog');
    await aliceDialog.getByRole('button', { name: 'Rename' }).click();
    await expect(aliceDialog).toBeHidden();
    await expect(row(grid(a, 'Invoices 2026'), 'ACME INV-4471')).toBeVisible();

    // …so bob's save is rejected by If-Match (412).
    await bobDialog.getByRole('button', { name: 'Rename' }).click();
    const conflict = b.getByRole('alertdialog', { name: 'This item changed, reload?' });
    await expect(conflict).toBeVisible();
    await expectNoAxeViolations(b, 'rename conflict');
    await conflict.getByRole('button', { name: 'Reload' }).click();
    await expect(row(grid(b, 'Invoices 2026'), 'ACME INV-4471')).toBeVisible();
  });

  test('step 10: uploading eicar.pdf shows "Failed: malware detected" and adds no document', async () => {
    test.setTimeout(120_000);
    const dialog = await uploadThroughDialog(a, 'Invoices 2026', [fixture('eicar.pdf')], /Finished: 0 added, 1 failed\./);
    await expect(dialog.getByText('Failed: malware detected')).toBeVisible();
    await expectNoAxeViolations(a, 'upload failed');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(row(grid(a, 'Invoices 2026'), 'eicar.pdf')).toHaveCount(0);
  });
});
