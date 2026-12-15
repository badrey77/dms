import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import {
  countOf,
  expectInviteConflict,
  globalSearch,
  gotoAdminFolders,
  inviteUser,
  openFirstHitPage,
  results,
  runQuery,
  runSavedSearch,
  saveSearch,
  setScope,
  takeOwnership,
  tickFacet,
} from './support/phase5';

/**
 * Phase 5 journey on the mock build (VITE_MOCK=1, MSW in the browser, `dms.mock.sample=phase5` seed: the Phase 4
 * data plus ~25 invoices / HR documents, an "Invoice" template, tags, and "HR / Private" without an Administrator
 * entry): the demo script's steps 1–9 (MASTER_PLAN Phase 5). axe runs on every new route and dialog.
 * Step 8's email and first sign-in are real-stack only (Mailpit, Keycloak).
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase5');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('Phase 5 journey on mocks: search, facets, fuzzy, scope, hit page, saved searches, ACL, live index, invite, admin folders', async ({ page }) => {
  test.setTimeout(240_000);

  // Step 1: alice presses / and types "acme": suggestions; Enter opens results with snippets and hit pages.
  await signInAs(page, 'Alice Martin');
  await globalSearch(page, 'acme');

  // Step 2: field and range terms become chips; only matching invoices; facets with counts; tick "paid".
  const all = await runQuery(page, 'vendor:"Acme SA" amount:[1000 TO 5000]', ['vendor:"Acme SA"', 'amount:[1000 TO 5000]']);
  expect(all).toBeGreaterThan(3);
  await expect(results(page).filter({ hasText: 'Globex' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Document type' }).getByRole('checkbox', { name: /^Invoice \(\d+\)/ })).toBeVisible();
  await tickFacet(page, 'Tags', 'paid');
  await expectNoAxeViolations(page, 'search with facets');
  await page.getByRole('button', { name: 'Clear all' }).click();
  await expect.poll(() => countOf(page)).toBe(all);

  // Step 3: fuzzy "acmee~", then scope Finance / Invoices 2026.
  const fuzzy = await runQuery(page, 'acmee~');
  expect(fuzzy).toBeGreaterThan(10);
  await expect(results(page).first().locator('mark').first()).toHaveText(/acme/i);
  await setScope(page, ['Acme Corp', 'Finance', 'Invoices 2026']);
  await expect.poll(() => countOf(page)).toBeLessThan(fuzzy);
  for (const text of await results(page).allTextContents()) expect(text).toContain('/Finance/Invoices 2026');

  // Step 4: a full-text hit on page 2 opens the viewer there with Find prefilled.
  await page.getByRole('button', { name: 'Search everywhere' }).click();
  await runQuery(page, '"payment is due"');
  const preview = page.getByRole('button', { name: /^Preview INV-/ }).first();
  await preview.click();
  await expect(page.getByRole('complementary', { name: /^Preview: / })).toBeVisible();
  await expectNoAxeViolations(page, 'search with preview pane');
  const hit = await openFirstHitPage(page);
  expect(hit.pageNo).toBe(2);
  await page.goBack();

  // Step 5: save "Big Acme invoices" shared with finance; maria runs it.
  await runQuery(page, 'vendor:"Acme SA" amount:>=1000', ['vendor:"Acme SA"', 'amount:>=1000']);
  await saveSearch(page, 'Big Acme invoices', { query: 'fin', option: /finance \(group\)/ });
  await signInAs(page, 'Maria Garcia');
  const forMaria = await runSavedSearch(page, 'Big Acme invoices');
  expect(forMaria).toBeGreaterThan(0);
  await expect(page.getByTestId('query-chip')).toHaveText(['vendor:"Acme SA"', 'amount:>=1000']);

  // Step 6: bob searches "acme": no Finance results and no Invoice type in the facets.
  await signInAs(page, 'Bob Brown');
  await page.goto(`${acme}/search?q=acme`);
  await countOf(page);
  for (const text of await results(page).allTextContents()) expect(text).not.toContain('/Finance');
  await expect(page.getByRole('group', { name: 'Document type' }).getByRole('checkbox', { name: /^Invoice/ })).toHaveCount(0);

  // Step 7: rename a document, then find it by its new name at once.
  await signInAs(page, 'Alice Martin');
  const id = await page.evaluate(async () => {
    const res = await fetch('/api/v1/search?q=%22Vendor%20list%22&limit=1');
    return ((await res.json()) as { items: Array<{ document: { id: string } }> }).items[0]!.document.id;
  });
  await page.goto(`${acme}/documents/${id}`);
  await page.getByRole('button', { name: 'Rename' }).first().click();
  const rename = page.getByRole('dialog', { name: /^Rename/ });
  await rename.getByRole('textbox').fill('Supplier register.pdf');
  await rename.getByRole('button', { name: 'Rename' }).click();
  await expect(rename).toBeHidden();
  await page.goto(`${acme}/search?q=supplier`);
  await expect(results(page).filter({ hasText: 'Supplier register.pdf' })).toBeVisible();

  // Step 8: admin invites Nina (finance); 409 for an existing email.
  await signInAs(page, 'Ada Admin');
  await inviteUser(page, { email: 'nina@acme.test', name: 'Nina', role: 'Indexer', group: 'finance' });
  await expect(page.getByRole('row').filter({ hasText: 'nina@acme.test' }).getByText('Active')).toBeVisible();
  await expectInviteConflict(page, 'nina@acme.test');

  // Step 9: Admin → Folders: HR / Private has no admin access; take ownership with a reason.
  await gotoAdminFolders(page);
  await expect(page.getByText('No admin access')).toHaveCount(1);
  expect(await takeOwnership(page, 'HR / Private', 'Audit request #12')).toBe(true);
  await expectNoAxeViolations(page, 'permissions dialog after take ownership');
  await page.getByRole('dialog', { name: 'Permissions: HR / Private' }).getByRole('button', { name: /^(Cancel|Close)$/ }).first().click();
  await expect(page.getByText('No admin access')).toHaveCount(0);
  await page.getByRole('link', { name: 'Open HR / Private' }).click();
  await expect(page.getByRole('grid', { name: 'Contents of Private' })).toBeVisible();
});

test('without admin.acls the Folders screen is forbidden and hidden; saved searches has an empty state', async ({ page }) => {
  await page.goto(acme + '/admin/folders');
  await expect(page.getByRole('heading', { level: 1, name: 'You do not have access' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Folders' })).toHaveCount(0);
  await page.goto(acme + '/search/saved');
  await expect(page.getByRole('heading', { name: 'No saved searches yet' })).toBeVisible();
  await expectNoAxeViolations(page, 'empty saved searches');
  await page.goto(acme + '/search');
  await expect(page.getByRole('heading', { name: 'Search your documents' })).toBeVisible();
  await expectNoAxeViolations(page, 'empty search page');
});
