import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, row } from './phase1';

/**
 * Phase 8 journey steps (MASTER_PLAN Phase 8 demo script) shared by the mock-mode spec (`e2e/phase8.spec.ts`) and the
 * real-stack demo (`e2e/demo/phase8.demo.ts`). Roles and visible text only.
 */

/** A tiny TIFF-like upload: the mock and the real stack only look at the name and size here (the real scan stage sniffs content). */
export const file = (name: string, mimeType = 'application/octet-stream', body = 'x') => ({ name, mimeType, buffer: Buffer.from(body) });

/** Drops files on the Browse area (HTML5 drop with a DataTransfer), as dragging them from the desktop would. */
export async function dropOnBrowse(page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>) {
  const dt = await page.evaluateHandle((list) => {
    const d = new DataTransfer();
    for (const f of list) d.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
    return d;
  }, files.map((f) => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] })));
  const area = page.getByTestId('browse-drop-area');
  await area.dispatchEvent('dragenter', { dataTransfer: dt });
  await area.dispatchEvent('dragover', { dataTransfer: dt });
  await expect(page.getByText(/^Drop to upload to /)).toBeVisible();
  await area.dispatchEvent('drop', { dataTransfer: dt });
}

/** The drawer opened by a drop: the current folder is the destination; picks the OCR language when given. */
export async function expectDrawer(page: Page, folderName: string, names: string[]) {
  const dialog = page.getByRole('dialog', { name: `Upload to ${folderName}` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(`Destination: ${folderName}`)).toBeVisible();
  const list = dialog.getByRole('list', { name: 'Selected files' });
  for (const n of names) await expect(list.getByText(n, { exact: true })).toBeVisible();
  return dialog;
}

export async function chooseOcrLanguage(page: Page, scope: ReturnType<Page['getByRole']>, option: string) {
  await scope.getByRole('button', { name: /OCR language/ }).click();
  await page.getByRole('option', { name: option }).click();
}

/** My imports: the stage list of a job shows `stage` in the given state ("OCR: in progress"). */
export function stageItem(page: Page, fileName: string, stage: string) {
  return page
    .getByRole('row')
    .filter({ has: page.getByText(fileName, { exact: true }) })
    .getByRole('list', { name: 'Processing stages' })
    .getByRole('listitem')
    .filter({ hasText: stage });
}

/** Text view of the open document: page text with its direction and OCR confidence. */
export async function openTextView(page: Page, docName: string) {
  await page.getByRole('radio', { name: 'Text', exact: true }).click();
  const text = page.getByRole('region', { name: new RegExp(`^Text of ${docName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
  await expect(text).toBeVisible();
  return text;
}

export async function openFolderDoc(page: Page, root: string, path: string[], name: string) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
  let current = root;
  for (const folder of path) {
    await row(grid(page, current), folder).getByRole('rowheader').dblclick();
    current = folder;
    await expect(grid(page, current)).toBeVisible();
  }
  await row(grid(page, current), name).getByRole('rowheader').dblclick();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

export { expectNoAxeViolations };
