import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Phase 1 journey steps (MASTER_PLAN Phase 1 demo script), shared by the real-stack demo spec
 * (`e2e/demo/phase1.demo.ts`, `pnpm demo:verify 1`) and the mock-mode spec (`e2e/phase1.spec.ts`).
 * Selectors use roles and visible text only, like a user would.
 */

export type UploadFile = string | { name: string; mimeType: string; buffer: Buffer };

/** axe on the current state of the page (WCAG 2.2 A/AA + best practices): zero violations. */
export async function expectNoAxeViolations(page: Page, context = '') {
  // Overlays fade in; scanning mid-animation reports false colour-contrast failures.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    // React Aria's off-screen live announcer briefly holds role="img" nodes labelled by elements that may have
    // unmounted (e.g. a grid row after navigation); it is library-internal and removed after a few seconds.
    .exclude('[data-live-announcer]')
    .analyze();
  const summary = results.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => `${n.target.join(' ')} ${n.html.slice(0, 160)}`).join(', ')}`,
  );
  expect(summary, `axe violations ${context}`).toEqual([]);
}

export const grid = (page: Page, folderName: string) => page.getByRole('grid', { name: `Contents of ${folderName}` });

export const row = (g: Locator, name: string) => g.getByRole('row').filter({ has: g.page().getByRole('rowheader', { name, exact: true }) });

export async function gotoBrowse(page: Page) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
}

/** New folder dialog; returns once the row is in the grid. */
export async function createFolder(page: Page, parentName: string, name: string) {
  await page.getByRole('button', { name: 'New folder' }).click();
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  await expect(dialog).toBeVisible();
  await expectNoAxeViolations(page, 'new folder dialog');
  await dialog.getByRole('textbox', { name: 'Folder name' }).fill(name);
  await dialog.getByRole('textbox', { name: 'Folder name' }).press('Enter');
  await expect(dialog).toBeHidden();
  await expect(row(grid(page, parentName), name)).toBeVisible();
}

/** Opens a grid row with a double-click (folders browse, documents open the viewer). */
export async function openRow(page: Page, folderName: string, name: string) {
  await row(grid(page, folderName), name).getByRole('rowheader').dblclick();
}

/** Upload dialog: choose files through the file chooser, confirm, wait until every file settled. */
export async function uploadThroughDialog(page: Page, folderName: string, files: UploadFile[], expectSummary: RegExp) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Upload to ${folderName}` });
  await expect(dialog).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose files…' }).click();
  await (await chooser).setFiles(files as Parameters<import('@playwright/test').FileChooser['setFiles']>[0]);
  await expectNoAxeViolations(page, 'upload dialog with files');
  await dialog.getByRole('button', { name: new RegExp(`^Upload ${files.length} files?$`) }).click();
  await expect(dialog.getByRole('status')).toHaveText(expectSummary, { timeout: 60_000 });
  return dialog;
}

/** Viewer: "Page 1 of N", zoom in, next page, thumbnail rail. */
export async function exerciseViewer(page: Page, pageCount: number) {
  const indicator = page.getByTestId('page-indicator');
  await expect(indicator).toHaveText(`Page 1 of ${pageCount}`);
  const pages = page.getByRole('region', { name: /^Pages of / });
  // First page actually has pixels: a pdf.js canvas that finished rendering, or a decoded page image (fallback).
  const first = pages.getByRole('img', { name: new RegExp(`^Page 1 of ${pageCount},`) });
  await expect(first).toBeVisible();
  await expect
    .poll(() =>
      first.evaluate((el) =>
        el instanceof HTMLImageElement ? el.complete && el.naturalWidth > 0 : (el as HTMLElement).dataset.rendered === 'true',
      ),
    )
    .toBe(true);

  const zoom = page.getByTestId('zoom-level');
  const before = await zoom.textContent();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).not.toHaveText(before ?? '');
  if (pageCount > 1) {
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(indicator).toHaveText(`Page 2 of ${pageCount}`);
    const rail = page.getByRole('navigation', { name: 'Page thumbnails' });
    await rail.getByRole('button', { name: `Page ${pageCount}` }).click();
    await expect(indicator).toHaveText(`Page ${pageCount} of ${pageCount}`);
    await rail.getByRole('button', { name: 'Page 1' }).click();
  }
  await page.getByRole('button', { name: 'Fit to width' }).click();
  await expectNoAxeViolations(page, 'viewer');
}

/** Check-in dialog with a new file and a comment; waits for "Processing new version…" then v+1 in the header. */
export async function checkInNewVersion(page: Page, docName: string, file: UploadFile, comment: string, expectVersion: number) {
  await page.getByRole('button', { name: 'Check in…' }).click();
  const dialog = page.getByRole('dialog', { name: `Check in “${docName}”` });
  await expect(dialog).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Choose file…' }).click();
  await (await chooser).setFiles(file as Parameters<import('@playwright/test').FileChooser['setFiles']>[0]);
  await dialog.getByRole('textbox', { name: 'Comment' }).fill(comment);
  await expectNoAxeViolations(page, 'check-in dialog');
  await dialog.getByRole('button', { name: 'Check in new version' }).click();
  await expect(page.getByText('Processing new version…')).toBeVisible();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(page.getByTestId('current-version')).toHaveText(`v${expectVersion}`);
  await expect(page.getByText('Checked out by you', { exact: true })).toBeHidden();
}

/** Texts of the Activity tab's action labels, newest first. */
export async function activityActions(page: Page): Promise<string[]> {
  await page.getByRole('tab', { name: 'Activity' }).click();
  const list = page.getByRole('list', { name: 'Activity' });
  await expect(list).toBeVisible();
  await expectNoAxeViolations(page, 'activity tab');
  return (await list.getByTestId('activity-action').allTextContents()).map((s) => s.trim());
}

/** True when `needles` appear in `hay` in this order (not necessarily adjacent). */
export function inOrder(hay: string[], needles: string[]): boolean {
  let i = 0;
  for (const h of hay) if (h === needles[i]) i++;
  return i === needles.length;
}

/** Rename via F2 on a grid row. Returns the dialog (for the conflict case). */
export async function renameWithF2(page: Page, folderName: string, from: string, to: string) {
  const r = row(grid(page, folderName), from);
  await r.getByRole('rowheader').click();
  await page.keyboard.press('F2');
  const dialog = page.getByRole('dialog', { name: `Rename “${from}”` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'New name' }).fill(to);
  return dialog;
}
