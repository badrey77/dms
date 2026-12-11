import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { activityActions, createFolder, expectNoAxeViolations, gotoBrowse, grid, inOrder, openRow, row, uploadThroughDialog } from '../support/phase1';
import {
  breakInheritanceAndGrant,
  deactivateUser,
  dragOntoTreeFolder,
  expectMalwareInMyUploads,
  expectReaderView,
  giveRole,
  moveWithDialog,
  reactivateUser,
  restoreFromTrash,
  trashDocument,
} from '../support/phase2';

/**
 * Phase 2 demo script (MASTER_PLAN, Phase 2, steps 2–7 and 10) in a real browser against the running compose
 * stack: `pnpm demo:phase2`, then `pnpm demo:verify 2`. Steps 8–9 (audit verify, audit API) are terminal and API
 * checks run by the CORE stream's verifier, not the browser.
 *
 * Seed from T2.90 (phase2-interfaces.md §8): groups finance (alice, maria) and hr (alice, bob); Finance/Invoices 2026
 * with invoice-acme.pdf and invoice-acme-v2.pdf; HR/Contracts; ivan without roles; admin (acme) and gina (globex
 * admin); password "demo". The Finance document is invoice-acme.pdf (override with DMS_DEMO_FINANCE_DOC). Each
 * user signs in once through Keycloak and keeps a browser context, like the separate browsers of the script.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const globex = `http://globex.localhost:${PORT}`;
const fixture = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/fixtures/${name}`, import.meta.url));
const authDir = fileURLToPath(new URL('../../test-results-demo/.auth/', import.meta.url));
const statePath = (tenant: string, user: string) => `${authDir}${tenant}-${user}.json`;
const MOVE_TARGET = 'Moved by demo';
const INVOICES = 'Invoices 2026';
const FINANCE_DOC = process.env.DMS_DEMO_FINANCE_DOC ?? 'invoice-acme.pdf';
const SECOND_DOC = 'invoice-acme-v2.pdf';

async function keycloakSignIn(page: Page, username: string, password: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

/**
 * Signs `user` in through the tenant's realm once and stores the session. globex users are brokered: they sign in
 * through the "Globex SSO" button (realm ext-globex), as in the Phase 0 demo.
 */
async function saveSession(browser: Browser, origin: string, tenant: string, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin + '/');
  await expect(page).toHaveURL(new RegExp(`/realms/t-${tenant}/`));
  if (tenant === 'globex') {
    await page.getByRole('link', { name: /Globex SSO/ }).click();
    await expect(page).toHaveURL(/\/realms\/ext-globex\//);
  }
  await keycloakSignIn(page, user, 'demo');
  await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  await context.storageState({ path: statePath(tenant, user) });
  await context.close();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 2 demo', () => {
  const contexts: BrowserContext[] = [];
  let a: Page; // alice
  let b: Page; // bob
  let ad: Page; // admin
  let financeUrl = '';
  let financeDoc = '';

  test.beforeAll(async ({ browser }) => {
    mkdirSync(authDir, { recursive: true });
    for (const u of ['alice', 'bob', 'admin']) await saveSession(browser, acme, 'acme', u);
    const open = async (tenant: string, u: string) => {
      const c = await browser.newContext({ storageState: statePath(tenant, u) });
      contexts.push(c);
      return c.newPage();
    };
    a = await open('acme', 'alice');
    b = await open('acme', 'bob');
    ad = await open('acme', 'admin');
  });

  test.afterAll(async () => {
    for (const c of contexts) await c.close();
  });

  test('setup: alice notes the Finance document URL', async () => {
    await a.goto(acme + '/browse');
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', INVOICES);
    financeDoc = FINANCE_DOC;
    await openRow(a, INVOICES, financeDoc);
    await expect(a.getByRole('heading', { level: 1, name: financeDoc })).toBeVisible();
    financeUrl = a.url();
  });

  test('step 2: bob sees HR but not Finance; the Finance URL is "Not found"', async () => {
    await b.goto(acme + '/');
    await gotoBrowse(b);
    const root = grid(b, 'Acme Corp');
    await expect(row(root, 'HR')).toBeVisible();
    await expect(row(root, 'Finance')).toHaveCount(0);
    await b.goto(financeUrl);
    await expect(b.getByRole('heading', { level: 1, name: /not found/i })).toBeVisible();
    await expectNoAxeViolations(b, 'not found');
  });

  test('step 3: alice breaks inheritance and gives bob Reader', async () => {
    await a.goto(financeUrl);
    await expect(a.getByRole('heading', { level: 1, name: financeDoc })).toBeVisible();
    await breakInheritanceAndGrant(a, financeDoc, 'Finance', { query: 'bob', name: /Bob/ });
  });

  test('step 4: bob reloads the URL: read-only, Download available, Check out hidden', async () => {
    await b.goto(financeUrl);
    await expectReaderView(b, financeDoc);
    await expectNoAxeViolations(b, 'reader view');
  });

  test('step 5: alice moves (keyboard dialog and drag), deletes and restores; Activity shows each action', async () => {
    await a.goto(acme + '/browse');
    await openRow(a, 'Acme Corp', 'Finance');
    if ((await row(grid(a, 'Finance'), MOVE_TARGET).count()) === 0) await createFolder(a, 'Finance', MOVE_TARGET);
    await openRow(a, 'Finance', INVOICES);
    const moved = SECOND_DOC;
    // Keyboard dialog: Invoices 2026 → Finance/Moved by demo; then drag it back onto "Invoices 2026" in the tree.
    await moveWithDialog(a, INVOICES, moved, ['Finance', MOVE_TARGET]);
    await gotoBrowse(a);
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', MOVE_TARGET);
    await dragOntoTreeFolder(a, MOVE_TARGET, moved, INVOICES, 'Finance');

    await gotoBrowse(a);
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', INVOICES);
    await trashDocument(a, INVOICES, moved);
    await restoreFromTrash(a, moved);

    await gotoBrowse(a);
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', INVOICES);
    await openRow(a, INVOICES, moved);
    const actions = await activityActions(a);
    expect(inOrder(actions, ['Restored from trash', 'Moved to trash', 'Moved']), actions.join(', ')).toBe(true);
  });

  test('step 6: admin deactivates bob ("Your account is disabled"), reactivates him, gives ivan indexer', async () => {
    await ad.goto(acme + '/');
    await deactivateUser(ad, 'Bob Brown');
    await b.reload();
    await expect(b.getByRole('heading', { level: 1, name: 'Your account is disabled' })).toBeVisible();
    await expectNoAxeViolations(b, 'account disabled');
    await reactivateUser(ad, 'Bob Brown');
    await giveRole(ad, 'Indexer', 'Ivan Indexer');
  });

  test('step 7: alice uploads eicar.pdf; My uploads: "Failed: malware detected (quarantined)", Retry disabled', async () => {
    await a.goto(acme + '/browse');
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', INVOICES);
    const dialog = await uploadThroughDialog(a, INVOICES, [fixture('eicar.pdf')], /Finished: 0 added, 1 failed\./);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expectMalwareInMyUploads(a, 'eicar.pdf');
  });

  test('step 10: the acme document path on the globex host (gina) is "Not found"', async ({ browser }) => {
    await saveSession(browser, globex, 'globex', 'gina');
    const c = await browser.newContext({ storageState: statePath('globex', 'gina') });
    contexts.push(c);
    const g = await c.newPage();
    await g.goto(globex + new URL(financeUrl).pathname);
    await expect(g.getByTestId('tenant-name')).toHaveText('Globex Inc');
    await expect(g.getByRole('heading', { level: 1, name: /not found/i })).toBeVisible();
  });
});
