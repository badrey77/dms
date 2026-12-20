import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations, gotoBrowse, grid, openRow, row, uploadThroughDialog } from '../support/phase1';
import { pagesRegion, textRegion } from '../support/phase3';

/**
 * Phase 11 demo script (docs/demo/phase-11.md) in a real browser against the running compose stack: `pnpm demo:phase11`, then
 * `pnpm demo:verify 11`. Step 1: alice opens an HR letter, finds "123-45-6789" with Find & redact, draws a box over the IBAN and applies
 * the redactions with the reason "GDPR". Step 2: the progress, then the switcher offers `Original | Redacted r1`. Step 3: bob (a Reader
 * without "view unredacted") sees only the redacted copy: no SSN in the Text view, no Original option, `content?original=true` answers
 * 403. Step 4: bob's search for the SSN finds nothing, alice's finds the letter. The API side is `tools/demo/phase11-probe.mjs`.
 *
 * Re-runnable: every run uploads its own run-stamped copy of tools/demo/fixtures/hr-letter.pdf into the HR folder (the seeded
 * "HR letter" is left untouched, so it can still be used by hand), so the copy under test has no earlier redaction run (always r1).
 * Credentials: alice and bob, password `demo`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const ROOT = fileURLToPath(new URL('../../../../tools/demo/', import.meta.url));
const RUN = Date.now().toString(36);
const FILE = `HR letter ${RUN}.pdf`;
const SSN = '123-45-6789';
const IBAN = 'FR7630006000011234567890189';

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

async function openLetter(page: Page): Promise<string> {
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'HR');
  await expect(grid(page, 'HR')).toBeVisible();
  await openRow(page, 'HR', FILE);
  const heading = page.getByRole('heading', { level: 1, name: FILE });
  await expect(heading).toBeVisible();
  const name = (await heading.textContent())!.trim();
  await expect(pagesRegion(page, name)).toBeVisible({ timeout: 60_000 });
  return name;
}

/** Finds `text` in the search page's result list; polls (indexing, redaction) until `present` holds. */
async function searchFinds(page: Page, query: string, present: boolean) {
  const count = async () => {
    await page.goto(`${acme}/search?q=${encodeURIComponent(query)}`);
    await expect(page.getByTestId('search-count')).toHaveText(/^[\d,]+ results?$/, { timeout: 30_000 }); // not "Searching..."
    return page.getByText(FILE).count();
  };
  const poll = expect.poll(count, { timeout: 90_000, intervals: [1500, 3000] });
  if (present) await poll.toBeGreaterThan(0);
  else await poll.toBe(0);
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 11 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let docName = '';
  let docId = '';

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
  });
  test.afterAll(async () => {
    await alice?.context.close();
  });

  test('step 1: alice finds "123-45-6789", draws a box over the IBAN and applies the redactions (reason GDPR)', async () => {
    test.setTimeout(240_000);
    const page = alice.page;
    // Own run-stamped copy of the HR letter (see the header).
    await gotoBrowse(page);
    await openRow(page, 'Acme Corp', 'HR');
    await expect(grid(page, 'HR')).toBeVisible();
    await uploadThroughDialog(page, 'HR', [{ name: FILE, mimeType: 'application/pdf', buffer: readFileSync(ROOT + 'fixtures/hr-letter.pdf') }], /Finished: 1 added/);
    await page.keyboard.press('Escape');
    await expect(row(grid(page, 'HR'), FILE)).toBeVisible({ timeout: 60_000 });
    docName = await openLetter(page);
    docId = /\/documents\/([^/?]+)/.exec(page.url())![1]!;

    // Find & redact: the SSN.
    await expect(page.getByTestId('annotation-toolbar')).toBeVisible();
    await expectNoAxeViolations(page, 'viewer with the redaction buttons');
    await page.getByRole('button', { name: 'Find & redact…' }).click();
    const find = page.getByRole('dialog', { name: 'Find and redact' });
    await find.getByRole('textbox', { name: 'Text to find' }).fill(SSN);
    await find.getByRole('button', { name: 'Search' }).click();
    const list = find.getByRole('list', { name: 'Matches' });
    await expect(list.getByRole('checkbox')).toHaveCount(1);
    await expect(list).toContainText(SSN);
    await find.getByRole('button', { name: 'Select all' }).click();
    await expectNoAxeViolations(page, 'find and redact dialog');
    await find.getByRole('button', { name: 'Mark 1 match' }).click();
    await expect(find).toBeHidden();
    await expect(page.getByTestId('pending-count')).toHaveText('(1)');

    // A box over the IBAN: the Redact tool, dragged across the word.
    await page.getByRole('toolbar', { name: 'Annotation tools' }).getByRole('button', { name: 'Redact', exact: true }).click();
    const layer = pagesRegion(page, docName).locator('[data-page="1"]');
    const word = layer.getByText(IBAN, { exact: true }).first();
    await word.scrollIntoViewIfNeeded();
    const b = (await word.boundingBox())!;
    await page.mouse.move(b.x - 4, b.y - 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width + 4, b.y + b.height + 2, { steps: 8 });
    await page.mouse.up();
    const mark = page.getByRole('dialog', { name: 'Redaction mark' });
    await expect(mark).toBeVisible();
    await mark.getByLabel('Reason').selectOption('financial');
    await mark.getByRole('button', { name: 'Add mark' }).click();
    await expect(mark).toBeHidden();
    await expect(page.getByTestId('pending-count')).toHaveText('(2)');
    await page.getByRole('toolbar', { name: 'Annotation tools' }).getByRole('button', { name: 'Select', exact: true }).click();

    // Apply redactions: confirm with the count, a required reason.
    await page.getByRole('button', { name: /^Apply redactions/ }).click();
    const apply = page.getByRole('dialog', { name: 'Apply redactions' });
    await expect(apply.getByTestId('apply-summary')).toContainText('Apply 2 pending redactions?');
    await expect(apply.getByTestId('apply-summary')).toContainText('permanent');
    const confirm = apply.getByRole('button', { name: 'Apply 2 redactions' });
    await expect(confirm).toBeDisabled();
    await apply.getByRole('textbox', { name: /Reason/ }).fill('GDPR');
    await expectNoAxeViolations(page, 'apply redactions dialog');
    await confirm.click();
    await expect(apply).toBeHidden();
  });

  test('step 2: progress, then the switcher offers Original | Redacted r1 and the marks are applied', async () => {
    test.setTimeout(240_000);
    const page = alice.page;
    const switcher = page.getByRole('radiogroup', { name: 'Copy shown' });
    await expect(switcher.getByRole('radio', { name: 'Redacted r1' })).toBeChecked({ timeout: 180_000 });
    await expect(switcher.getByRole('radio', { name: 'Original' })).toBeVisible();
    await expect(page.getByTestId('redaction-progress')).toBeHidden();
    await expect(page.getByTestId('pending-count')).toHaveText('(0)');
    // The redacted copy has no SSN in its text, the original still has.
    await page.getByRole('radio', { name: 'Text', exact: true }).click();
    await expect(textRegion(page, docName)).toBeVisible();
    await expect(textRegion(page, docName)).not.toContainText(SSN);
    await switcher.getByText('Original', { exact: true }).click();
    await expect(textRegion(page, docName)).toContainText(SSN, { timeout: 30_000 });
    await switcher.getByText('Redacted r1', { exact: true }).click();
    await expect(textRegion(page, docName)).not.toContainText(SSN);
    await expectNoAxeViolations(page, 'viewer on the redacted copy');
  });

  test('step 3: bob sees only the redacted copy: no SSN in the Text view, no Original option, ?original=true is 403', async ({ browser }) => {
    test.setTimeout(120_000);
    const bob = await signedIn(browser, 'bob', /^Bob Brown ?, account menu$/);
    try {
      const page = bob.page;
      const name = await openLetter(page);
      await expect(page.getByTestId('rendition-label')).toHaveText('Redacted r1');
      await expect(page.getByRole('radio', { name: 'Original' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Redact', exact: true })).toHaveCount(0);
      await page.getByRole('radio', { name: 'Text', exact: true }).click();
      await expect(textRegion(page, name)).toBeVisible();
      await expect(textRegion(page, name)).not.toContainText(SSN);
      await expect(textRegion(page, name)).not.toContainText(IBAN);
      await expectNoAxeViolations(page, 'bob on the redacted copy');
      // Fetched by the page (its session cookie): Node, behind page.request, cannot resolve *.localhost.
      const status = await page.evaluate(async (u) => (await fetch(u, { redirect: 'manual' })).status, `/api/v1/documents/${docId}/content?original=true`);
      expect(status).toBe(403);
    } finally {
      await bob.context.close();
    }
  });

  test('step 4: bob searches "123-45-6789": no result; alice finds the letter', async ({ browser }) => {
    test.setTimeout(240_000);
    await searchFinds(alice.page, SSN, true);
    const bob = await signedIn(browser, 'bob', /^Bob Brown ?, account menu$/);
    try {
      await searchFinds(bob.page, 'Welcome', true); // the letter is indexed for bob (redacted text), so an empty result below is meaningful
      await searchFinds(bob.page, SSN, false);
    } finally {
      await bob.context.close();
    }
  });
});
