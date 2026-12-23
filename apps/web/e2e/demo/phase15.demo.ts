import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations } from '../support/phase1';
import { approveByTyping, auditJourney, dryRunSweep, expectDisposedDocument, openDisposed, proposeDue } from '../support/phase15';

/**
 * Phase 15 demo script (docs/demo/phase-15.md) in a real browser against the running compose stack: `pnpm demo:phase15`, then `pnpm demo:verify 15`.
 * Step 1: rita moves into Records -> Retention due: the run's invoices are due (the workspace clock is at +2d, run-stamped 1-day schedule), the held one
 * is listed as excluded ("Under legal hold: Case 2026-17 <run>"), the dry-run sweep says the same, and she proposes a batch (the held invoice is skipped).
 * Step 2: Disposition -> the batch: Approve asks for the typed code (disabled until it matches), the worker runs it to Done, the log says who and when.
 * Step 3: a destroyed invoice from Browse: pill "Disposed", the stub (schedule, batch), the certificate of destruction (PDF) and every action disabled
 * with "Disposed: content destroyed". Step 4 (the garbage collector) is `pnpm demo:gc --grace=0` and the dev route is covered by the probe. Step 5:
 * audrey: Audit -> actor rita, action document.disposed, the detail drawer, Export CSV (the file downloads when the job is done) and Verify chain.
 *
 * Re-runnable although disposals are permanent: `tools/demo/phase15-fixture.mjs` creates a run-stamped folder, three invoices, a one-day schedule and a hold,
 * and moves the clock to +2d; the last test resets the clock. Credentials: rita, audrey, password `demo`. The API side is `tools/demo/phase15-probe.mjs`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const tool = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/${name}`, import.meta.url));

async function keycloak(page: Page, username: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  // On Docker Desktop for Windows a request through the published port occasionally stalls before reaching the edge: navigate again.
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

test.describe('Phase 15 demo', () => {
  let rita: { context: BrowserContext; page: Page };
  let audrey: { context: BrowserContext; page: Page };
  let fixture: { run: string; folder: string; invoices: string[]; held: string; hold: string; schedule: string };
  let code = '';

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(300_000);
    const out = execFileSync(process.execPath, [tool('phase15-fixture.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 280_000, encoding: 'utf8' });
    fixture = JSON.parse(out.trim().split('\n').pop()!);
    rita = await signedIn(browser, 'rita', /^Rita .* ?, account menu$/);
    audrey = await signedIn(browser, 'audrey', /^Audrey .* ?, account menu$/);
  });
  test.afterAll(async () => {
    try {
      execFileSync(process.execPath, [tool('phase15-fixture.mjs'), '--reset'], { stdio: 'ignore', timeout: 60_000 });
    } catch {
      /* the probe resets the clock too */
    }
    await rita?.context.close();
    await audrey?.context.close();
  });

  test('step 1: Retention due lists the run, excludes the held invoice, and proposes a batch', async () => {
    test.setTimeout(120_000);
    const page = rita.page;
    const reason = `Under legal hold: ${fixture.hold}`;
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Retention due' })).toBeVisible();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Retention due' }).click();
    await page.getByRole('textbox', { name: 'Search by name' }).fill(fixture.run);
    await expect(page.getByText(fixture.invoices[0]!).first()).toBeVisible();
    await expect(page.getByText(fixture.schedule).first()).toBeVisible();
    await dryRunSweep(page, reason);
    code = await proposeDue(page, { search: fixture.run, heldReason: reason });
  });

  test('step 2: Approve needs the typed batch code, the worker runs the batch to Done', async () => {
    test.setTimeout(180_000);
    await approveByTyping(rita.page, code);
    await expect(rita.page.getByTestId('batch-counts')).toContainText('2 documents: 2 destroyed');
  });

  test('step 3: a destroyed invoice shows the stub, the certificate and disabled actions', async () => {
    test.setTimeout(120_000);
    const page = rita.page;
    await openDisposed(page, fixture.invoices[0]!, [fixture.folder]);
    await expectDisposedDocument(page, code, fixture.schedule);
    // The held invoice was skipped and is untouched.
    await expect(page.getByRole('heading', { level: 1, name: fixture.invoices[0]! })).toBeVisible();
  });

  test('step 5: audrey filters the audit, exports the CSV and verifies the chain', async () => {
    test.setTimeout(180_000);
    const page = audrey.page;
    await page.goto(acme + '/');
    await auditJourney(page, { query: 'rita', option: /Rita/ }, 'document.disposed');
    await expectNoAxeViolations(page, 'audit explorer after the journey');
  });
});
