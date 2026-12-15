import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './phase1';

/**
 * Phase 5 journey steps (MASTER_PLAN Phase 5 demo script), shared by the real-stack demo spec
 * (`e2e/demo/phase5.demo.ts`, `pnpm demo:verify 5`) and the mock-mode spec (`e2e/phase5.spec.ts`).
 * Selectors use roles and visible text only.
 */

export const resultCount = (page: Page) => page.getByTestId('search-count');
export const results = (page: Page) => page.getByRole('list', { name: 'Results' }).getByTestId('search-result');

/** Waits until the results are not being fetched any more. */
export async function settled(page: Page) {
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
}

export async function countOf(page: Page): Promise<number> {
  await settled(page);
  await expect(resultCount(page)).toHaveText(/^[\d,]+ results?$/);
  return Number((await resultCount(page).textContent())!.replace(/[^\d]/g, ''));
}

/** Step 1: `/` focuses the top bar box; typing shows suggestions; Enter opens S10 with highlighted snippets and hit pages. */
export async function globalSearch(page: Page, text: string) {
  const box = page.getByRole('combobox', { name: 'Search documents' });
  await expect(box).toBeVisible();
  // The shortcut listener is attached once the app shell has rendered; retry the key press until it lands.
  await expect(async () => {
    await page.locator('body').click({ position: { x: 5, y: 200 } });
    await page.keyboard.press('/');
    await expect(box).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await box.pressSequentially(text, { delay: 30 });
  await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Search' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search\\?q=${encodeURIComponent(text)}$`));
  await countOf(page);
  await expect(results(page).first().locator('mark').first()).toBeVisible();
  await expect(page.getByTestId('hit-page').first()).toHaveText(/^p\. \d+$/);
  await expectNoAxeViolations(page, 'search results');
}

/** Runs a query in S10's QueryInput (replacing what is there); field terms become chips. */
export async function runQuery(page: Page, q: string, chips: string[] = []) {
  const chipList = page.getByRole('list', { name: 'Field terms' });
  // Remove existing chips, then type.
  while (await chipList.getByRole('button').count()) await chipList.getByRole('button').first().click();
  const input = page.getByRole('searchbox', { name: 'Search query' });
  await input.fill(q);
  await input.press('Enter');
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(q);
  if (chips.length) await expect(page.getByTestId('query-chip')).toHaveText(chips);
  return countOf(page);
}

/** Step 2: ticks a facet value; the count drops and the live region says so; the checkbox keeps focus. */
export async function tickFacet(page: Page, group: string, value: string): Promise<number> {
  const before = await countOf(page);
  const box = page.getByRole('group', { name: group }).getByRole('checkbox', { name: new RegExp(`^${value} \\(`) });
  await box.click({ force: true }); // React Aria: the input is visually hidden; the state follows the URL
  await expect(box).toBeChecked();
  await expect.poll(() => countOf(page)).toBeLessThan(before);
  await expect(resultCount(page)).toHaveAttribute('role', 'status');
  await expect(box).toBeFocused();
  return countOf(page);
}

/** Step 3: "Search in…" → expand the path in the tree → pick the last folder. */
export async function setScope(page: Page, path: string[]) {
  await page.getByRole('button', { name: 'Search in…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Search in a folder' });
  await expect(dialog).toBeVisible();
  const tree = dialog.getByRole('treegrid', { name: 'Folders' }).or(dialog.getByRole('tree', { name: 'Folders' }));
  for (const name of path.slice(0, -1)) {
    const item = tree.getByRole('row', { name, exact: true }).or(tree.getByRole('treeitem', { name, exact: true }));
    await item.first().click();
    if ((await item.first().getAttribute('aria-expanded')) !== 'true') await page.keyboard.press('ArrowRight');
  }
  const last = path.at(-1)!;
  const target = tree.getByRole('row', { name: last, exact: true }).or(tree.getByRole('treeitem', { name: last, exact: true }));
  await target.first().click();
  await expectNoAxeViolations(page, 'search scope dialog');
  await dialog.getByRole('button', { name: 'Search in this folder' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('search-scope')).toContainText(path.slice(1).join(' / ')); // the root is the first entry, not shown
}

/** Step 4: opens the first full-text hit page; the viewer lands there with Find prefilled. */
export async function openFirstHitPage(page: Page) {
  const link = page.getByTestId('hit-page').first();
  const label = (await link.textContent())!;
  const pageNo = Number(label.replace(/[^\d]/g, ''));
  const href = (await link.getAttribute('href'))!;
  const find = new URLSearchParams(href.split('?')[1]).get('find') ?? '';
  await link.click();
  await expect(page).toHaveURL(/\/documents\//);
  await expect(page.getByRole('searchbox', { name: 'Find in document' })).toHaveValue(find);
  // The viewer keeps `page` in the URL except for page 1 (the default).
  if (pageNo === 1) await expect(page).not.toHaveURL(/[?&]page=(?!1(&|$))/);
  else await expect(page).toHaveURL(new RegExp(`[?&]page=${pageNo}(&|$)`));
  await expect(page.getByTestId('find-status')).toHaveText(/\d+ of \d+/);
  return { pageNo, find };
}

/** Step 5: Save search with a name, shared with a group. */
export async function saveSearch(page: Page, name: string, share: { query: string; option: RegExp }) {
  await page.getByRole('button', { name: 'Save search' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save search' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(name);
  await dialog.getByRole('combobox', { name: 'Person or group' }).pressSequentially(share.query, { delay: 30 });
  await page.getByRole('option', { name: share.option }).click();
  await dialog.getByRole('button', { name: 'Add' }).click();
  await expect(dialog.getByRole('list', { name: 'Shared with' })).toContainText(share.option);
  await expectNoAxeViolations(page, 'save search dialog');
  await dialog.getByRole('button', { name: 'Save search' }).click();
  await expect(dialog).toBeHidden();
}

/** Step 5 (other user): Saved searches lists it as shared; Run opens S10 with the query. */
export async function runSavedSearch(page: Page, name: string) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Saved searches' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Saved searches' })).toBeVisible();
  await expectNoAxeViolations(page, 'saved searches');
  await page.getByRole('link', { name: `Run ${name}` }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Search' })).toBeVisible();
  return countOf(page);
}

/** Step 8: Admin → Users → Invite user; the user is listed at once (pre-provisioned, Active). */
export async function inviteUser(page: Page, user: { email: string; name: string; role?: string; group: string }) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Users' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
  await page.getByRole('button', { name: 'Invite user' }).click();
  const dialog = page.getByRole('dialog', { name: 'Invite user' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Email/ }).fill(user.email);
  await dialog.getByRole('textbox', { name: /^Display name/ }).fill(user.name);
  if (user.role) await dialog.getByRole('checkbox', { name: user.role, exact: true }).check({ force: true });
  await dialog.getByRole('checkbox', { name: user.group, exact: true }).check({ force: true });
  await expectNoAxeViolations(page, 'invite user dialog');
  await dialog.getByRole('button', { name: 'Send invitation' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('searchbox', { name: 'Search users' }).fill(user.email);
  await expect(page.getByRole('row').filter({ hasText: user.email })).toBeVisible();
}

/** The invite dialog answers 409 inline for an existing email. */
export async function expectInviteConflict(page: Page, email: string) {
  await page.getByRole('button', { name: 'Invite user' }).click();
  const dialog = page.getByRole('dialog', { name: 'Invite user' });
  await dialog.getByRole('textbox', { name: /^Email/ }).fill(email);
  await dialog.getByRole('textbox', { name: /^Display name/ }).fill('Duplicate');
  await dialog.getByRole('button', { name: 'Send invitation' }).click();
  await expect(dialog.getByText('A user with this email already exists.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
}

export const foldersGrid = (page: Page) => page.getByRole('grid', { name: 'Folders' });

export async function gotoAdminFolders(page: Page) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Folders' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Folders' })).toBeVisible();
  await expect(foldersGrid(page)).toBeVisible();
  await expectNoAxeViolations(page, 'admin folders');
}

/**
 * Step 9: the folder is marked "No admin access"; Take ownership with a reason; the Permissions dialog opens.
 * Returns false when the folder was already taken over (a previous run): its Permissions dialog opens instead.
 */
export async function takeOwnership(page: Page, path: string, reason: string): Promise<boolean> {
  const take = page.getByRole('button', { name: `Take ownership of ${path}…` });
  if (!(await take.isVisible())) {
    await page.getByRole('button', { name: `Permissions of “${path}”…` }).click();
    await expect(page.getByRole('dialog', { name: `Permissions: ${path}` })).toBeVisible();
    return false;
  }
  await expect(page.getByRole('row').filter({ has: take }).getByText('No admin access')).toBeVisible();
  await take.click();
  const dialog = page.getByRole('dialog', { name: `Take ownership of “${path}”` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Take ownership' }).click();
  await expect(dialog.getByText('Enter the reason for taking ownership.')).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Reason/ }).fill(reason);
  await expectNoAxeViolations(page, 'take ownership dialog');
  await dialog.getByRole('button', { name: 'Take ownership' }).click();
  await expect(page.getByRole('dialog', { name: `Permissions: ${path}` })).toBeVisible();
  return true;
}
