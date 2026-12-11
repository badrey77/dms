import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, grid, openRow, row, uploadThroughDialog, activityActions, inOrder } from './support/phase1';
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
} from './support/phase2';

/**
 * Phase 2 journey on the mock build (VITE_MOCK=1, MSW in the browser, `dms.mock.sample=phase2` seed): the demo
 * script's steps 2–7 and 10 (MASTER_PLAN Phase 2). One browser context per tenant: the mock world is kept in
 * localStorage, so signing out and in as another demo user (bob, alice, admin) sees the same data.
 * axe runs on every new route and dialog.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const host = (sub: string) => `http://${sub}.localhost:${PORT}`;
const acme = host('acme');
const pdf = (name: string) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7 mock') });

async function switchUser(page: Page, origin: string, displayName: string, returnTo = '/', expectShell = true) {
  await page.getByRole('button', { name: /, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.goto(`${origin}/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  await expect(page.getByRole('list', { name: 'Sign in as one of the demo users' })).toBeVisible();
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  if (expectShell) await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    localStorage.setItem('dms.mock.sample', 'phase2');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

test('Phase 2 journey on mocks: ACLs, move/trash/restore, admin, my uploads, cross-tenant', async ({ page }) => {
  test.setTimeout(180_000);

  // Note the Finance document URL (alice is the default mock user).
  await page.goto(acme + '/');
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Budget-2027.pdf');
  await expect(page.getByRole('heading', { level: 1, name: 'Budget-2027.pdf' })).toBeVisible();
  const financeDoc = new URL(page.url()).pathname;

  // Step 2: bob sees HR, not Finance; the Finance URL is "Not found".
  await switchUser(page, acme, 'Bob Brown', '/browse');
  const root = grid(page, 'Acme Corp');
  await expect(row(root, 'HR')).toBeVisible();
  await expect(row(root, 'Finance')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New folder' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Users' })).toHaveCount(0);
  await page.goto(acme + financeDoc);
  await expect(page.getByRole('heading', { level: 1, name: /not found/i })).toBeVisible();

  // Step 3: alice breaks inheritance and grants bob Reader.
  await switchUser(page, acme, 'Alice Martin', financeDoc);
  await expect(page.getByRole('heading', { level: 1, name: 'Budget-2027.pdf' })).toBeVisible();
  await breakInheritanceAndGrant(page, 'Budget-2027.pdf', 'Finance', { query: 'bob', name: /Bob Brown/ });

  // Step 4: bob reads it: Download, no Check out.
  await switchUser(page, acme, 'Bob Brown', financeDoc);
  await expectReaderView(page, 'Budget-2027.pdf');
  await expectNoAxeViolations(page, 'reader view');

  // Step 5: alice moves (keyboard dialog), drags, deletes and restores; the Activity tab shows each action.
  await switchUser(page, acme, 'Alice Martin', '/browse');
  await openRow(page, 'Acme Corp', 'Finance');
  await moveWithDialog(page, 'Finance', 'Q4-report.pdf', ['Finance', 'Archive']);
  await dragOntoTreeFolder(page, 'Finance', 'Budget-2027.pdf', 'Invoices');
  await openRow(page, 'Finance', 'Archive');
  await trashDocument(page, 'Archive', 'Q4-report.pdf');
  await restoreFromTrash(page, 'Q4-report.pdf');
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'Archive');
  await openRow(page, 'Archive', 'Q4-report.pdf');
  const actions = await activityActions(page);
  expect(inOrder(actions, ['Restored from trash', 'Moved to trash', 'Moved']), actions.join(', ')).toBe(true);

  // Step 6: admin deactivates bob → "Your account is disabled"; reactivates; gives ivan the indexer role.
  await switchUser(page, acme, 'Ada Admin', '/');
  await deactivateUser(page, 'Bob Brown');
  await switchUser(page, acme, 'Bob Brown', '/browse', false);
  await expect(page.getByRole('heading', { level: 1, name: 'Your account is disabled' })).toBeVisible();
  await expectNoAxeViolations(page, 'account disabled');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await expectNoAxeViolations(page, 'mock login');
  await page.getByRole('button', { name: 'Sign in as Ada Admin' }).click();
  await reactivateUser(page, 'Bob Brown');
  await giveRole(page, 'Indexer', 'Ivan Indexer');

  // Step 7: alice uploads eicar.pdf → My uploads: "Failed: malware detected (quarantined)", Retry disabled.
  await switchUser(page, acme, 'Alice Martin', '/browse');
  await openRow(page, 'Acme Corp', 'Finance');
  const upload = await uploadThroughDialog(page, 'Finance', [pdf('eicar.pdf')], /Finished: 0 added, 1 failed\./);
  await upload.getByRole('button', { name: 'Close' }).click();
  await expectMalwareInMyUploads(page, 'eicar.pdf');

  // Step 10: the acme document path on the globex host (gina, globex admin) is "Not found".
  await page.goto(host('globex') + financeDoc);
  await expect(page.getByRole('button', { name: /^Gina .* ?, account menu$/ })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: /not found/i })).toBeVisible();
});

test('non-admins get the 403 page on admin routes', async ({ page }) => {
  await page.goto(acme + '/admin/roles');
  await expect(page.getByRole('heading', { level: 1, name: 'You do not have access' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Roles' })).toHaveCount(0);
  await expectNoAxeViolations(page, '403');
});
