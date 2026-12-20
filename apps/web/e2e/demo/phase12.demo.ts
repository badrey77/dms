import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import {
  expectNoAxeViolations,
  gotoBrowse,
  grid,
  openRow,
  row,
  uploadThroughDialog,
} from '../support/phase1';
import { openTask, openTasks, outcome, rejectWithComment, tasksNav } from '../support/phase12';

/**
 * Phase 12 demo script (docs/demo/phase-12.md) in a real browser against the running compose stack: `pnpm demo:phase12`, then
 * `pnpm demo:verify 12`. Step 1: alice uploads an invoice of 4 800 into Finance / Invoice inbox; once filed it is **In workflow**. Step 2:
 * the task "Review invoice ..." sits in her AP clerks queue; she opens it (document embedded), comments "ok" and approves. Step 3: maria's
 * Tasks show "Manager approval ..." with the document embedded; Reject needs a comment. Step 4: alice sees the document **Filed** and the history
 * on the Workflow tab, restarts the workflow, and after both approvals the document is **Active** with two runs.
 *
 * Re-runnable: the fixture `tools/demo/fixtures/invoices/acme-4800.pdf` carries invoice number INV-4800, and the Invoice template's duplicate check
 * (vendor + invoice no, Phase 9) would send a second upload to review. So every run builds its own copy with `acmeInvoice` (the generator of that
 * fixture, same layout and total 4 800,00) and a fresh invoice number `INV-<4 digits>`; the task titles of the run carry that number. The seeded
 * file stays untouched for the manual demo. Credentials: alice and maria, password `demo`. The API side is `tools/demo/phase12-probe.mjs`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const GENERATOR = fileURLToPath(
  new URL('../../../../tools/demo/fixtures/make-phase12-fixtures.mjs', import.meta.url),
);
const NO = `INV-${1000 + Math.floor(Math.random() * 8999)}`;
const FILE = `invoice ${NO}.pdf`;

async function keycloak(page: Page, username: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function signedIn(
  browser: Browser,
  username: string,
  displayName: RegExp,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await keycloak(page, username);
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
  return { context, page };
}

/** Reloads the page until `check` holds (the pipeline and the engine finish in the background; the stream may be blocked by a proxy). */
async function eventually(page: Page, check: () => Promise<void>, timeout = 120_000) {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      await check();
      return;
    } catch (e) {
      if (Date.now() > until) throw e;
      await page.waitForTimeout(2000);
      await page.reload();
    }
  }
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 12 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let maria: { context: BrowserContext; page: Page };
  let docUrl = '';

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
    maria = await signedIn(browser, 'maria', /^Maria Manager ?, account menu$/);
  });
  test.afterAll(async () => {
    await alice?.context.close();
    await maria?.context.close();
  });

  test('step 1: alice uploads an invoice of 4 800; once filed it is In workflow', async () => {
    test.setTimeout(240_000);
    const page = alice.page;
    const { acmeInvoice } = (await import(GENERATOR)) as {
      acmeInvoice: (o: { no: string }) => Promise<Uint8Array>;
    };
    const buffer = Buffer.from(await acmeInvoice({ no: NO }));

    await gotoBrowse(page);
    await openRow(page, 'Acme Corp', 'Finance');
    await expect(grid(page, 'Finance')).toBeVisible();
    await openRow(page, 'Finance', 'Invoice inbox');
    // The probe that runs before trashes its invoices: the inbox can be empty, and an empty folder has no grid.
    await expect(
      grid(page, 'Invoice inbox').or(page.getByText('This folder is empty')),
    ).toBeVisible();
    await uploadThroughDialog(
      page,
      'Invoice inbox',
      [{ name: FILE, mimeType: 'application/pdf', buffer }],
      /Finished: 1 added/,
    );
    await page.keyboard.press('Escape');
    await expect(row(grid(page, 'Invoice inbox'), FILE)).toBeVisible({ timeout: 60_000 });
    await openRow(page, 'Invoice inbox', FILE);
    await expect(page.getByRole('heading', { level: 1, name: FILE })).toBeVisible();
    docUrl = page.url();
    // Filing runs the pipeline; then the auto-start rule of the seeded workflow puts the document In workflow.
    await eventually(page, () =>
      expect(page.getByTestId('lifecycle-badge')).toHaveText('In workflow', { timeout: 4000 }),
    );
    await expectNoAxeViolations(page, 'document In workflow');
  });

  test('step 2: the review task is in alice\'s queue; she comments "ok" and approves', async () => {
    test.setTimeout(120_000);
    const page = alice.page;
    await page.goto(acme + '/');
    await expect(tasksNav(page).getByTestId('nav-badge')).toBeVisible({ timeout: 30_000 });
    // A group task waits in the Queue until somebody claims it (completing claims it too), so it is not in Mine yet.
    await openTasks(page, 'Mine');
    await expect(page.getByText(`Review invoice ${NO}`)).toHaveCount(0);
    await openTasks(page, 'Queue');
    await expect(
      page.getByRole('grid', { name: 'Queue' }).getByText(`Review invoice ${NO}`),
    ).toBeVisible({ timeout: 30_000 });
    await expectNoAxeViolations(page, 'task inbox');
    await openTask(page, `Review invoice ${NO}`);
    await expect(page.getByTestId('task-document')).toBeVisible();
    await expect(page.getByTestId('task-document').getByRole('img').first()).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.getByText(NO).first()).toBeVisible();
    await expectNoAxeViolations(page, 'task detail');
    await page.getByRole('textbox', { name: 'Comment' }).fill('ok');
    await outcome(page, 'Approve').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    await expect(page.getByText(`Review invoice ${NO}: Approve`)).toBeVisible();
  });

  test('step 3: maria sees "Manager approval" with the document embedded; Reject needs a comment', async () => {
    test.setTimeout(120_000);
    const page = maria.page;
    await page.goto(acme + '/');
    await openTasks(page, 'Mine');
    await expect(
      page.getByRole('grid', { name: 'Mine' }).getByText(`Manager approval ${NO}`),
    ).toBeVisible({ timeout: 30_000 });
    await openTask(page, `Manager approval ${NO}`);
    await expect(page.getByTestId('task-document').getByRole('img').first()).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.getByText(/4[\s\u202f\u00a0,.]?800/).first()).toBeVisible();
    await rejectWithComment(page, 'Amount does not match the purchase order');
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    await expect(page.getByText(`Manager approval ${NO}: Reject`)).toBeVisible();
  });

  test('step 4: alice sees Filed and the history, restarts the workflow; maria approves; the document is Active', async () => {
    test.setTimeout(240_000);
    const page = alice.page;
    await page.goto(docUrl);
    await expect(page.getByRole('heading', { level: 1, name: FILE })).toBeVisible();
    await expect(page.getByText('Filed', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('lifecycle-badge')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Workflow' }).click();
    const tab = page.getByTestId('workflow-tab');
    await expect(tab.getByText('Rejected', { exact: true })).toBeVisible();
    await expect(tab.getByText('“ok”')).toBeVisible();
    await expect(tab.getByText('“Amount does not match the purchase order”')).toBeVisible();
    await expect(tab.getByText(/Approve/).first()).toBeVisible();
    await expect(tab.getByText(/Reject/).first()).toBeVisible();
    await expectNoAxeViolations(page, 'workflow tab with history');

    await tab.getByRole('button', { name: 'Start workflow' }).click();
    const dialog = page.getByRole('dialog', { name: /Start a workflow on/ });
    await expect(dialog.getByRole('button', { name: /Invoice approval/ })).toBeVisible();
    await expectNoAxeViolations(page, 'start workflow dialog');
    await dialog.getByRole('button', { name: 'Start workflow' }).click();
    await expect(page.getByTestId('lifecycle-badge')).toHaveText('In workflow');
    await expect(tab.getByTestId('workflow-run')).toHaveCount(2);

    // Run 2: the clerk approves (claiming first this time), then the manager.
    await openTasks(page, 'Queue');
    await openTask(page, `Review invoice ${NO}`);
    await page.getByRole('button', { name: 'Claim', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Release' })).toBeVisible();
    await outcome(page, 'Approve').click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

    const mp = maria.page;
    await mp.goto(acme + '/');
    await openTasks(mp, 'Mine');
    await expect(
      mp.getByRole('grid', { name: 'Mine' }).getByText(`Manager approval ${NO}`),
    ).toBeVisible({ timeout: 30_000 });
    await openTask(mp, `Manager approval ${NO}`);
    await outcome(mp, 'Approve').click();
    await expect(mp.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

    await page.goto(docUrl);
    await eventually(page, () =>
      expect(page.getByText('Active', { exact: true }).first()).toBeVisible({ timeout: 4000 }),
    );
    await page.getByRole('tab', { name: 'Workflow' }).click();
    await expect(page.getByTestId('workflow-run')).toHaveCount(2);
    await expect(
      page.getByTestId('workflow-run').first().getByText('Approved', { exact: true }),
    ).toBeVisible();
    await expectNoAxeViolations(page, 'document Active with two runs');
  });
});
