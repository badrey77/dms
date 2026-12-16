import { expect, type Locator, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, gotoBrowse, openRow, row } from './phase1';
import { pagesRegion, textRegion } from './phase3';

/**
 * Phase 6 journey steps (MASTER_PLAN Phase 6 demo script), shared by the real-stack demo spec
 * (`e2e/demo/phase6.demo.ts`, `pnpm demo:verify 6`) and the mock-mode spec (`e2e/phase6.spec.ts`).
 */

export const shapes = (page: Page, type?: string): Locator =>
  page.locator(`[data-testid="annotation-shape"]${type ? `[data-type="${type}"]` : ''}`);

export const annotationList = (page: Page) => page.getByRole('list', { name: 'Annotations of this version' });
export const annotationRows = (page: Page, type?: string) =>
  annotationList(page).locator(`[data-testid="annotation-row"]${type ? `[data-type="${type}"]` : ''}`);

/** Browse → Finance → Invoices 2026 → the document (double-clicks, as a user would). */
export async function openInvoice(page: Page, rootName: string, docName: string) {
  await gotoBrowse(page);
  await openRow(page, rootName, 'Finance');
  await openRow(page, 'Finance', 'Invoices 2026');
  await openRow(page, 'Invoices 2026', docName);
  await expect(page.getByRole('heading', { level: 1, name: docName })).toBeVisible();
  await expect(pagesRegion(page, docName)).toBeVisible();
}

/** Both view (pages with their overlay next to the Text view). */
export async function bothView(page: Page, docName: string) {
  await page.getByRole('radio', { name: 'Both', exact: true }).click();
  await expect(textRegion(page, docName)).toBeVisible();
}

/** Clicks a point of page `n` (fractions of the page), kept inside the visible part of the page column. */
export async function pointOnPage(page: Page, docName: string, n: number, fx: number, fy: number): Promise<{ x: number; y: number }> {
  const layer = page.locator(`[data-testid="annotation-layer"][data-annotation-page="${n}"]`);
  await layer.waitFor();
  await layer.scrollIntoViewIfNeeded();
  const box = (await layer.boundingBox())!;
  const view = (await pagesRegion(page, docName).boundingBox())!;
  const x = box.x + box.width * fx;
  const y = Math.min(Math.max(box.y + box.height * fy, view.y + 24), view.y + view.height - 24);
  return { x, y };
}

export async function chooseTool(page: Page, name: 'Select' | 'Highlight' | 'Note' | 'Stamp' | 'Rectangle' | 'Redact') {
  const tool = page.getByRole('toolbar', { name: 'Annotation tools' }).getByRole('button', { name, exact: true });
  await tool.click();
  await expect(tool).toHaveAttribute('aria-pressed', 'true');
}

/** Step 1a: selects `word` in the Text view and presses "Highlight selection". */
export async function highlightWord(page: Page, docName: string, word: string) {
  const text = textRegion(page, docName);
  await expect(text.getByText(new RegExp(`\\b${word}\\b`)).first()).toBeVisible({ timeout: 15_000 });
  const found = await page.evaluate((w) => {
    const root = document.querySelector('[data-testid="text-pane"]')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const m = new RegExp(`\\b${w}\\b`).exec(n.textContent ?? '');
      if (!m) continue;
      const r = document.createRange();
      r.setStart(n, m.index);
      r.setEnd(n, m.index + w.length);
      const s = window.getSelection()!;
      s.removeAllRanges();
      s.addRange(r);
      return true;
    }
    return false;
  }, word);
  expect(found, `"${word}" in the Text view`).toBe(true);
  await page.getByRole('button', { name: 'Highlight selection' }).click();
  await expect(page.getByTestId('annotation-status')).toContainText(/Highlight added on page \d+/, { timeout: 15_000 });
}

/** Step 1b: Note tool, click on the page, type the text, "Add note". */
export async function addNote(page: Page, docName: string, text: string) {
  await chooseTool(page, 'Note');
  const at = await pointOnPage(page, docName, 1, 0.8, 0.12);
  await page.mouse.click(at.x, at.y);
  const dialog = page.getByRole('dialog', { name: 'Add a note' });
  await expect(dialog).toBeVisible();
  await expectNoAxeViolations(page, 'note dialog');
  await dialog.getByRole('textbox', { name: 'Note' }).fill(text);
  await dialog.getByRole('button', { name: 'Add note' }).click();
  await expect(dialog).toBeHidden();
}

/** Step 1c: Stamp tool, pick the stamp, click on the page. */
export async function addStamp(page: Page, docName: string, label: string) {
  await chooseTool(page, 'Stamp');
  await page.getByLabel('Stamp to place').selectOption({ label });
  const at = await pointOnPage(page, docName, 1, 0.5, 0.3);
  await page.mouse.click(at.x, at.y);
  await expect(page.getByTestId('annotation-status')).toContainText(/Stamp added on page \d+/, { timeout: 15_000 });
  await chooseTool(page, 'Select');
}

export async function openAnnotationsTab(page: Page): Promise<Locator> {
  await page.getByRole('tab', { name: 'Annotations' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Annotations' });
  await expect(panel).toBeVisible();
  return panel;
}

/** Step 2: focus each row with the keyboard, edit the note, delete the stamp, toggle Show: notes. */
export async function annotationsTabJourney(page: Page, noteText: string, editedText: string) {
  const panel = await openAnnotationsTab(page);
  await expectNoAxeViolations(page, 'Annotations tab');
  const rows = annotationRows(page);
  const count = await rows.count();
  expect(count).toBeGreaterThanOrEqual(3);
  await rows.first().locator('[data-annotation-row]').focus();
  for (let i = 0; i < count; i++) {
    await expect(rows.nth(i).locator('[data-annotation-row]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rows.nth(i).locator('[data-annotation-row]')).toHaveAttribute('aria-current', 'true');
    if (i < count - 1) await page.keyboard.press('ArrowDown');
  }

  // Edit the note.
  await rows.filter({ hasText: noteText }).getByRole('button', { name: /^Edit Note on page/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Note' });
  await expectNoAxeViolations(page, 'edit note dialog');
  await dialog.getByRole('textbox', { name: 'Note' }).fill(editedText);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(annotationRows(page, 'note').filter({ hasText: editedText })).toHaveCount(1);

  // Delete the stamp.
  const stamps = annotationRows(page, 'stamp');
  const before = await stamps.count();
  await stamps.first().getByRole('button', { name: /^Delete Stamp on page/ }).click();
  await expect(stamps).toHaveCount(before - 1);

  // Show: notes off and on.
  const show = panel.getByRole('group', { name: 'Show' });
  const notes = show.getByRole('checkbox', { name: 'Notes' });
  const toggle = () => show.getByText('Notes', { exact: true }).click();
  await expect(shapes(page, 'note').first()).toBeVisible();
  await toggle();
  await expect(notes).not.toBeChecked();
  await expect(shapes(page, 'note')).toHaveCount(0);
  await expect(annotationRows(page, 'note')).toHaveCount(1); // the list still has it
  await toggle();
  await expect(notes).toBeChecked();
  await expect(shapes(page, 'note').first()).toBeVisible();
}

/** Step 3: Redact tool, drag over the words `from` … `to` on page `n`; reason; hatched pending mark and the panel text. */
export async function redactBetween(page: Page, docName: string, n: number, from: string, to: string) {
  await page.getByRole('button', { name: `Page ${n}`, exact: true }).click();
  await chooseTool(page, 'Redact');
  const layer = pagesRegion(page, docName).locator(`[data-page="${n}"]`);
  const first = layer.getByText(from, { exact: true }).first();
  await first.scrollIntoViewIfNeeded();
  const a = (await first.boundingBox())!;
  // The closing word is the one on the same line, to the right of the first.
  let b = a;
  for (const candidate of await layer.getByText(to, { exact: true }).all()) {
    const box = await candidate.boundingBox();
    if (box && Math.abs(box.y - a.y) < 6 && box.x > b.x) b = box;
  }
  expect(b.x, `"${to}" after "${from}" on page ${n}`).toBeGreaterThan(a.x);
  await page.mouse.move(a.x - 4, a.y - 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width + 4, b.y + b.height + 2, { steps: 8 });
  await page.mouse.up();
  const dialog = page.getByRole('dialog', { name: 'Redaction mark' });
  await expect(dialog).toBeVisible();
  await expectNoAxeViolations(page, 'redaction dialog');
  await dialog.getByLabel('Reason').selectOption('financial');
  await dialog.getByRole('button', { name: 'Add mark' }).click();
  await expect(dialog).toBeHidden();
  const mark = shapes(page, 'redaction').first();
  await expect(mark).toHaveAttribute('data-status', 'pending');
  // Hatched outline, not a solid fill.
  await expect(mark.getByTestId('redaction-box')).toHaveAttribute('fill', /^url\(#hatch-\d+\)$/);
  await expect(mark.getByTestId('redaction-box')).toHaveAttribute('stroke-dasharray', /.+/);
  await chooseTool(page, 'Select');
  const panel = await openAnnotationsTab(page);
  await expect(panel.getByText('Redactions are applied in a later release')).toBeVisible();
  await expect(annotationRows(page, 'redaction')).toHaveCount(1);
  await expectNoAxeViolations(page, 'viewer with a pending redaction mark');
}

/** Step 4: Versions → Compare v1 and v2 → two synced page columns and the metadata of each version. */
export async function compareVersions(page: Page, docName: string) {
  await page.getByRole('tab', { name: 'Versions' }).click();
  await page.getByRole('link', { name: 'Compare v1 and v2' }).click();
  await expect(page).toHaveURL(/\/documents\/[^/]+\/versions\/compare\?a=1&b=2/);
  await expect(page.getByRole('heading', { level: 1, name: 'Compare v1 and v2' })).toBeVisible();
  const v1 = page.getByRole('region', { name: `Pages of v1 of ${docName}` });
  const v2 = page.getByRole('region', { name: `Pages of v2 of ${docName}` });
  await expect(v1).toBeVisible();
  await expect(v2).toBeVisible();
  await expect(page.getByTestId('metadata-diff')).toBeVisible();
  await expectNoAxeViolations(page, 'version compare');
  // Scrolling one column moves the other.
  await expect.poll(() => v1.evaluate((el) => el.scrollHeight > el.clientHeight + 40)).toBe(true);
  await v1.evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  });
  await expect.poll(() => v2.evaluate((el) => el.scrollTop)).toBeGreaterThan(10);
  const top1 = await v1.evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  const top2 = await v2.evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  expect(Math.abs(top1 - top2)).toBeLessThan(0.05);
}

/** The names of the grid rows (first column), in order. */
export async function rowNames(page: Page, folderName: string): Promise<string[]> {
  return (await grid(page, folderName).getByRole('rowheader').allTextContents()).map((s) => s.trim());
}

/**
 * Step 5: selects `names` in the folder's grid (click, then Ctrl+click), "Move to…" → the destination path (keyboard in
 * the tree) → "Move here". Returns once the dialog is closed; the caller checks the toast and the result dialog.
 */
export async function bulkMoveTo(page: Page, folderName: string, names: string[], path: string[]) {
  const g = grid(page, folderName);
  await row(g, names[0]!).getByRole('rowheader').click();
  for (const name of names.slice(1)) await row(g, name).getByRole('rowheader').click({ modifiers: ['Control'] });
  await page.getByRole('button', { name: 'Move to…' }).click();
  const dialog = page.getByRole('dialog', { name: `Move ${names.length} items to…` });
  const tree = dialog.getByRole('treegrid', { name: 'Destination folders' });
  await expect(tree).toBeVisible();
  await tree.getByRole('row').first().focus();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="treegrid"]'))).toBe(true);
  for (const [i, name] of path.entries()) {
    for (let n = 0; n < 60; n++) {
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
}

/** The one progress toast of a bulk operation. */
export const progressToast = (page: Page, count: number) =>
  page.getByRole('region', { name: 'Notifications' }).getByText(new RegExp(`^Moving ${count} documents to`));
