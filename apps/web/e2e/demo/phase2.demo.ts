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
 * Seed expected from T2.90: groups finance (alice) and hr (bob); folders Finance and HR with ingested documents;
 * ivan without roles; admin (acme) and gina (globex admin); password "demo". The Finance document is the first
 * document listed in Finance, unless DMS_DEMO_FINANCE_DOC names it. Each user signs in once through Keycloak and
 * keeps a browser context, like the separate browsers of the script.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const globex = `http://globex.localhost:${PORT}`;
const fixture = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/fixtures/${name}`, import.meta.url));
const authDir = fileURLToPath(new URL('../../test-results-demo/.auth/', import.meta.url));
const statePath = (tenant: string, user: string) => `${authDir}${tenant}-${user}.json`;
const MOVE_TARGET = 'Moved by demo';

async function keycloakSignIn(page: Page, username: string, password: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

/** Signs `user` in through the tenant's realm once and stores the session. */
async function saveSession(browser: Browser, origin: string, tenant: string, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin + '/');
  await expect(page).toHaveURL(new RegExp(`/realms/t-${tenant}/`));
  await keycloakSignIn(page, user, 'demo');
  await expect(page).toHaveURL(new RegExp(`^${origin}/`));
  await context.storageState({ path: statePath(tenant, user) });
  await context.close();
}

/** Lists the document rows of a folder's grid (names), in display order. */
async function documentNames(page: Page, folderName: string): Promise<string[]> {
  const g = grid(page, folderName);
  await expect(g.getByRole('row').nth(1)).toBeVisible();
  const rows = g.getByRole('row').filter({ hasText: 'Document' });
  return (await rows.getByRole('rowheader').allTextContents()).map((s) => s.trim());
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
    await expect(a.getByRole('heading', { level: 1, name: 'Finance' })).toBeVisible();
    financeDoc = process.env.DMS_DEMO_FINANCE_DOC ?? (await documentNames(a, 'Finance'))[0]!;
    expect(financeDoc, 'a document in Finance').toBeTruthy();
    await openRow(a, 'Finance', financeDoc);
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
    const docs = (await documentNames(a, 'Finance')).filter((n) => n !== financeDoc);
    expect(docs.length, 'two more Finance documents to move').toBeGreaterThanOrEqual(1);
    const moved = docs[0]!;
    await moveWithDialog(a, 'Finance', moved, ['Finance', MOVE_TARGET]);
    if (docs[1]) await dragOntoTreeFolder(a, 'Finance', docs[1], MOVE_TARGET);

    await openRow(a, 'Finance', MOVE_TARGET);
    await trashDocument(a, MOVE_TARGET, moved);
    await restoreFromTrash(a, moved);

    await gotoBrowse(a);
    await openRow(a, 'Acme Corp', 'Finance');
    await openRow(a, 'Finance', MOVE_TARGET);
    await openRow(a, MOVE_TARGET, moved);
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
    const dialog = await uploadThroughDialog(a, 'Finance', [fixture('eicar.pdf')], /Finished: 0 added, 1 failed\./);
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
