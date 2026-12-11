import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, row } from './phase1';

/**
 * Phase 2 journey steps (MASTER_PLAN Phase 2 demo script, steps 2–7 and 10), shared by the real-stack demo spec
 * (`e2e/demo/phase2.demo.ts`, `pnpm demo:verify 2`) and the mock-mode spec (`e2e/phase2.spec.ts`).
 * Selectors use roles and visible text only.
 */

/** Selects a grid row with a single click (no navigation). */
export async function selectRow(page: Page, folderName: string, name: string) {
  await row(grid(page, folderName), name).getByRole('rowheader').click();
}

/** Viewer ⋯ → Permissions…; returns the dialog once loaded (axe-checked). */
export async function openPermissionsFromViewer(page: Page, docName: string) {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Permissions…' }).click();
  const dialog = page.getByRole('dialog', { name: `Permissions: ${docName}` });
  await expect(dialog.getByRole('table')).toBeVisible();
  await expectNoAxeViolations(page, 'permissions dialog');
  return dialog;
}

/** Step 3: "Inherited from <folder>" → Break inheritance → add `who` with `preset` → Save. */
export async function breakInheritanceAndGrant(page: Page, docName: string, folderName: string, who: { query: string; name: RegExp }, preset = 'Reader') {
  const dialog = await openPermissionsFromViewer(page, docName);
  await expect(dialog.getByText(`Inherited from ${folderName}`, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Break inheritance' }).click();
  await expect(dialog.getByText('Inheritance will be broken when you save')).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Person, group or role' }).pressSequentially(who.query, { delay: 50 });
  await page.getByRole('option', { name: who.name }).first().click();
  if (preset !== 'Reader') {
    await dialog.getByRole('button', { name: /^Access/ }).click();
    await page.getByRole('option', { name: preset, exact: true }).click();
  }
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('checkbox', { name: new RegExp(`^Download for ${who.name.source}`) })).toBeChecked();
  await expectNoAxeViolations(page, 'permissions dialog, editing');
  await dialog.getByRole('button', { name: 'Save permissions' }).click();
  await expect(dialog).toBeHidden();
}

/** Step 4: the document opens read-only for a Reader: Download available, Check out hidden. */
export async function expectReaderView(page: Page, docName: string) {
  await expect(page.getByRole('heading', { level: 1, name: docName })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check out' })).toHaveCount(0);
}

/**
 * Step 5a: Move to… with the keyboard-only dialog. `path` lists the tree labels from the root's child down to the
 * destination (e.g. ['Finance', 'Archive']); Right opens a folder, Down moves, Enter selects.
 */
export async function moveWithDialog(page: Page, folderName: string, docName: string, path: string[]) {
  await selectRow(page, folderName, docName);
  await page.getByRole('button', { name: 'Move to…' }).click();
  const dialog = page.getByRole('dialog', { name: `Move “${docName}” to…` });
  const tree = dialog.getByRole('treegrid', { name: 'Destination folders' });
  await expect(tree).toBeVisible();
  await expectNoAxeViolations(page, 'move dialog');
  // Keyboard only: focus the tree (root row), then walk down to each folder of the path.
  await tree.getByRole('row').first().focus();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="treegrid"]'))).toBe(true);
  for (const [i, name] of path.entries()) {
    for (let n = 0; n < 50; n++) {
      const focused = await page.evaluate(() => {
        const r = document.activeElement?.closest('[role="row"]');
        return (r?.getAttribute('aria-label') ?? r?.textContent ?? '').trim();
      });
      if (focused === name || focused.startsWith(name)) break;
      await page.keyboard.press('ArrowDown');
    }
    if (i < path.length - 1) await page.keyboard.press('ArrowRight');
  }
  await page.keyboard.press('Enter');
  await expect(dialog.getByTestId('move-target')).toHaveText(`Destination: ${path.at(-1)}`);
  await dialog.getByRole('button', { name: 'Move here' }).click();
  await expect(dialog).toBeHidden();
  await expect(row(grid(page, folderName), docName)).toHaveCount(0);
}

/** Step 5b: drag a grid row onto a folder of the folder tree. */
export async function dragOntoTreeFolder(page: Page, folderName: string, docName: string, targetFolder: string, parentFolder = folderName) {
  const source = row(grid(page, folderName), docName);
  const tree = page.getByRole('treegrid', { name: 'Folder tree' });
  const target = tree.getByRole('row', { name: targetFolder, exact: true }).first();
  if (!(await target.isVisible())) {
    const parent = tree.getByRole('row', { name: parentFolder, exact: true }).first();
    if ((await parent.getAttribute('aria-expanded')) !== 'true') await parent.getByRole('button', { name: `Expand or collapse ${parentFolder}` }).click();
  }
  await expect(target).toBeVisible();
  await source.dragTo(target);
  await expect(row(grid(page, folderName), docName)).toHaveCount(0);
}

/** Step 5c: Delete (toolbar) → confirm → the row leaves the grid. */
export async function trashDocument(page: Page, folderName: string, docName: string) {
  await selectRow(page, folderName, docName);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: `Delete “${docName}”?` });
  await expect(confirm).toBeVisible();
  await expectNoAxeViolations(page, 'delete confirmation');
  await confirm.getByRole('button', { name: 'Move to trash' }).click();
  await expect(row(grid(page, folderName), docName)).toHaveCount(0);
}

/** Step 5d: Trash view → Restore. */
export async function restoreFromTrash(page: Page, docName: string) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Trash' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Trash' })).toBeVisible();
  const trash = page.getByRole('grid', { name: 'Trash' });
  await expect(trash.getByRole('rowheader', { name: docName })).toBeVisible();
  await expectNoAxeViolations(page, 'trash');
  await trash.getByRole('button', { name: `Restore ${docName}` }).click();
  await expect(page.getByText(new RegExp(`“${docName}” restored to`))).toBeVisible();
  await expect(trash.getByRole('rowheader', { name: docName })).toHaveCount(0);
}

export async function gotoAdmin(page: Page, section: 'Users' | 'Roles') {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: section }).click();
  await expect(page.getByRole('heading', { level: 1, name: section })).toBeVisible();
}

/** Step 6a: Admin → Users → Deactivate <name> (confirmed). */
export async function deactivateUser(page: Page, displayName: string) {
  await gotoAdmin(page, 'Users');
  const table = page.getByRole('grid', { name: 'Users' });
  await expect(table.getByText(displayName, { exact: true })).toBeVisible();
  await expectNoAxeViolations(page, 'admin users');
  await table.getByRole('button', { name: `Deactivate ${displayName}` }).click();
  const confirm = page.getByRole('alertdialog', { name: `Deactivate ${displayName}?` });
  await expectNoAxeViolations(page, 'deactivate dialog');
  await confirm.getByRole('button', { name: 'Deactivate' }).click();
  await expect(table.getByRole('button', { name: `Reactivate ${displayName}` })).toBeVisible();
}

export async function reactivateUser(page: Page, displayName: string) {
  await gotoAdmin(page, 'Users');
  const table = page.getByRole('grid', { name: 'Users' });
  await table.getByRole('button', { name: `Reactivate ${displayName}` }).click();
  await expect(table.getByRole('button', { name: `Deactivate ${displayName}` })).toBeVisible();
}

/** Step 6b: Admin → Roles → Members of <role> → add <user>. */
export async function giveRole(page: Page, roleName: string, displayName: string) {
  await gotoAdmin(page, 'Roles');
  const table = page.getByRole('grid', { name: 'Roles' });
  await expect(table.getByRole('button', { name: `Members of ${roleName}…` })).toBeVisible();
  await expectNoAxeViolations(page, 'admin roles');
  await table.getByRole('button', { name: `Members of ${roleName}…` }).click();
  const dialog = page.getByRole('dialog', { name: `Members of ${roleName}` });
  await expect(dialog.getByRole('button', { name: /Add a user/ })).toBeVisible();
  await expectNoAxeViolations(page, 'role members dialog');
  await dialog.getByRole('button', { name: /Add a user/ }).click();
  await page.getByRole('option', { name: displayName }).click();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('list', { name: `Members of ${roleName}` })).toContainText(displayName);
  await dialog.getByRole('button', { name: 'Close' }).click();
}

/** Step 7: My uploads shows the malware failure as text, with Retry disabled (not retryable). */
export async function expectMalwareInMyUploads(page: Page, fileName: string) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My uploads' }).click();
  const table = page.getByRole('grid', { name: 'My uploads' });
  const r = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: fileName }) }).first();
  await expect(r.getByText('Failed: malware detected (quarantined)')).toBeVisible({ timeout: 60_000 });
  await expect(r.getByRole('button', { name: `Retry ${fileName}` })).toBeDisabled();
  await expectNoAxeViolations(page, 'my uploads');
}
