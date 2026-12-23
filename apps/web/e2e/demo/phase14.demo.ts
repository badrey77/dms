import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations } from '../support/phase1';
import {
  apiFromPage,
  assignToTemplate,
  createHold,
  createSchedule,
  declareRecord,
  documentIdOf,
  expectDeleteBlocked,
  openInvoicesFolder,
  openRecordsTab,
  releaseHold,
} from '../support/phase14';
import { grid } from '../support/phase1';

/**
 * Phase 14 demo script (docs/demo/phase-14.md) in a real browser against the running compose stack: `pnpm demo:phase14`, then
 * `pnpm demo:verify 14`. Step 1: rita creates the schedule INV-7Y (created, 7 years, destroy, approval required) and assigns it to the Invoice
 * template after the impact preview ("Affects about N documents"). Step 2: she opens an invoice in Finance / Invoices 2026, its Records tab
 * shows INV-7Y with a due date 7 years after creation; Declare record: status Retained, Check out and Edit are disabled with "Record: content
 * frozen". Step 3: Records -> Legal holds -> New "Case 2026-17" on the folder Finance / Invoices 2026: a held-items count. Step 4: alice sees
 * Delete disabled with "Under legal hold: Case 2026-17" and the API answers 409 LEGAL_HOLD_ACTIVE (fetched from inside the page:
 * Playwright's `page.request` cannot resolve `*.localhost`). The hold is released at the end (a reason is required).
 *
 * Re-runnable although records are permanent: the script first runs `tools/demo/phase14-invoice.mjs`, which creates a fresh run-stamped
 * active invoice (and lets rita browse Finance), and the schedule code and the hold name carry a run stamp ("INV-7Y-1234", "Case 2026-17 1234").
 * Credentials: rita, alice and the invoice's owner, password `demo`. The API side is `tools/demo/phase14-probe.mjs`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const tool = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/${name}`, import.meta.url));
// 6000-9999: the seeded invoices use INV-2603.., INV-4471 and INV-5000..INV-5288 (a same invoice number sends the ingest to review).
const RUN = String(6000 + Math.floor(Math.random() * 4000));
const CODE = `INV-7Y-${RUN}`;
const HOLD = `Case 2026-17 ${RUN}`;

async function keycloak(page: Page, username: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  // On Docker Desktop for Windows a request through the published port occasionally stalls before reaching the edge (seen on a
  // static asset after the probes): navigate again rather than wait on a dead socket. The assertion itself is unchanged.
  await expect(async () => {
    await page.goto(acme + '/');
    await expect(page).toHaveURL(/\/realms\/t-acme\//, { timeout: 10_000 });
  }).toPass({ timeout: 45_000 });
  await keycloak(page, username);
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
  return { context, page };
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 14 demo', () => {
  let rita: { context: BrowserContext; page: Page };
  let alice: { context: BrowserContext; page: Page };
  let invoice = '';
  let invoiceId = '';

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    const out = execFileSync(process.execPath, [tool('phase14-invoice.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 280_000, encoding: 'utf8' });
    const made = JSON.parse(out.trim().split('\n').pop()!) as { invoice: string; id: string };
    invoice = made.invoice;
    invoiceId = made.id;
    rita = await signedIn(browser, 'rita', /^Rita .* ?, account menu$/);
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
  });
  test.afterAll(async () => {
    await rita?.context.close();
    await alice?.context.close();
  });

  test('step 1: INV-7Y with the impact preview, assigned to the Invoice template', async () => {
    const page = rita.page;
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Retention', exact: true })).toBeVisible();
    await createSchedule(page, CODE);
    await expectNoAxeViolations(page, 'retention list');
    const affected = await assignToTemplate(page, CODE, 'Invoice');
    expect(affected).toBeGreaterThanOrEqual(1);
  });

  test('step 2: Records tab with the due date, Declare record, Check out and Edit disabled "Record: content frozen"', async () => {
    const page = rita.page;
    await openRecordsTab(page, invoice);
    expect(documentIdOf(page)).toBe(invoiceId);
    const tab = page.getByTestId('records-tab');
    await expect(tab.getByText(CODE, { exact: true })).toBeVisible();
    await expect(page.getByTestId('records-due')).toContainText(String(new Date().getFullYear() + 7));
    await expect(tab.getByText(/Template Invoice/)).toBeVisible();
    // Exactly 7 years after creation, from the Invoice template.
    const doc = (await apiFromPage(page, 'GET', `/api/v1/documents/${invoiceId}`)).json as unknown as { createdAt: string };
    const rec = (await apiFromPage(page, 'GET', `/api/v1/documents/${invoiceId}/records`)).json as unknown as { retention: { dueAt: string; source: { type: string } } };
    const due = new Date(doc.createdAt);
    due.setUTCFullYear(due.getUTCFullYear() + 7);
    expect(rec.retention.source.type).toBe('template');
    expect(new Date(rec.retention.dueAt).toISOString()).toBe(due.toISOString());
    await expectNoAxeViolations(page, 'records tab');
    await declareRecord(page);
    await expect(tab.getByText('Record', { exact: true }).first()).toBeVisible();
    const checkOut = page.getByRole('button', { name: 'Check out' });
    await expect(checkOut).toBeDisabled();
    await expect(checkOut).toHaveAccessibleDescription(/Record: content frozen/);
    await page.getByRole('tab', { name: 'Metadata' }).click();
    await expect(page.getByTestId('metadata-edit-reason')).toHaveText('Record: content frozen');
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
    await expectNoAxeViolations(page, 'a record in the viewer');
  });

  test('step 3: the hold "Case 2026-17" on Finance / Invoices 2026 and its held-items count', async () => {
    const page = rita.page;
    const row = await createHold(page, HOLD, ['Acme Corp', 'Finance', 'Invoices 2026']);
    await expect(row.getByTestId('hold-count')).toHaveText(/^[1-9]\d*$/);
    await row.getByRole('button', { name: `Held documents of ${HOLD}` }).click();
    await expect(page.getByTestId('held-items')).toContainText(invoice);
    await expect(page.getByTestId('held-total')).toContainText(/documents? held/);
    await expectNoAxeViolations(page, 'held items');
    await page.keyboard.press('Escape');
  });

  test('step 4: alice cannot delete a held invoice: Delete is disabled with the hold name, the API says 409 LEGAL_HOLD_ACTIVE', async () => {
    test.setTimeout(120_000);
    const page = alice.page;
    // The folder pill may take a moment (records consumer): reload until the pill shows.
    await expect(async () => {
      await openInvoicesFolder(page);
      await expect(grid(page, 'Invoices 2026').getByText('Legal hold').first()).toBeVisible({ timeout: 4000 });
    }).toPass({ timeout: 90_000 });
    await expectDeleteBlocked(page, invoice, new RegExp(`^Under legal hold: .*${HOLD}`));
    await page.keyboard.press('Enter'); // the row selected above (grid row action)
    await expect(page).toHaveURL(new RegExp(`/documents/${invoiceId}`));
    const res = await apiFromPage(page, 'DELETE', `/api/v1/documents/${invoiceId}`);
    // The invoice is a record (step 2): the guard reports the hold first (a hold wins over the freeze for delete).
    expect(res.status).toBe(409);
    expect(res.json?.code).toBe('LEGAL_HOLD_ACTIVE');
    expect(res.json?.holds?.map((h) => h.name)).toContain(HOLD);
  });

  test('release: rita releases the hold with a reason; a record stays frozen', async () => {
    const page = rita.page;
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Legal holds' }).click();
    await releaseHold(page, HOLD, 'Demo finished');
    const res = await apiFromPage(alice.page, 'DELETE', `/api/v1/documents/${invoiceId}`);
    expect(res.status).toBe(409);
    expect(res.json?.code).toBe('RECORD_FROZEN');
  });
});
