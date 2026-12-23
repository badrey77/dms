import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, grid, openRow, row } from './phase1';

/**
 * Phase 14 journey steps (MASTER_PLAN Phase 14 demo script) shared by the mock-mode spec (`e2e/phase14.spec.ts`) and the real-stack demo
 * (`e2e/demo/phase14.demo.ts`). Roles and visible text only.
 */

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

/** Step 1: Records -> Retention -> New: trigger "created" (default), 7 years (default), destroy, approval required; returns once listed. */
export async function createSchedule(page: Page, code: string) {
  await nav(page).getByRole('link', { name: 'Retention', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Retention' })).toBeVisible();
  await page.getByRole('button', { name: 'New schedule' }).click();
  const dialog = page.getByRole('dialog', { name: 'New retention schedule' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Code/ }).fill(code);
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(`Invoices, 7 years (${code})`);
  await expectNoAxeViolations(page, 'new retention schedule');
  await dialog.getByRole('button', { name: 'Create schedule' }).click();
  await expect(page.getByText(`Schedule ${code} created`).first()).toBeVisible();
  await expect(page.getByRole('button', { name: `Assign ${code}` })).toBeVisible();
}

/** Assigns the schedule to a template: reads the impact preview ("Affects about N documents") before confirming; returns N. */
export async function assignToTemplate(page: Page, code: string, template: string): Promise<number> {
  await page.getByRole('button', { name: `Assign ${code}` }).click();
  const dialog = page.getByRole('dialog', { name: `Assign ${code}` });
  await dialog.getByRole('button', { name: /Choose a template/ }).click();
  await page.getByRole('option', { name: template, exact: true }).click();
  const impact = dialog.getByTestId('impact-affected');
  await expect(impact).toHaveText(/Affects about \d+ documents?/);
  const n = Number(/\d+/.exec((await impact.textContent()) ?? '')?.[0]);
  await expectNoAxeViolations(page, 'impact preview');
  await dialog.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(page.getByText(new RegExp(`${code} assigned to ${template}`)).first()).toBeVisible();
  return n;
}

/** Browse -> Finance -> Invoices 2026 (from the root folder named `root`). */
export async function openInvoicesFolder(page: Page, root = 'Acme Corp') {
  await gotoBrowse(page);
  await openRow(page, root, 'Finance');
  await openRow(page, 'Finance', 'Invoices 2026');
  await expect(grid(page, 'Invoices 2026')).toBeVisible();
}

/**
 * The grid is virtualized and paged: on the real stack Finance / Invoices 2026 holds a hundred invoices of earlier phases, so the row
 * may not be rendered yet. Scrolls the grid (and presses Load more) until the row is in the DOM, like a user looking for it.
 */
export async function revealRow(page: Page, folderName: string, name: string) {
  const g = grid(page, folderName);
  await expect(g.getByRole('row').nth(1)).toBeVisible();
  const target = row(g, name);
  for (let i = 0; i < 80 && (await target.count()) === 0; i++) {
    const atEnd = await g.evaluate((el) => {
      let s: HTMLElement | null = el as HTMLElement;
      while (s && !(s.scrollHeight > s.clientHeight + 4 && getComputedStyle(s).overflowY !== 'visible')) s = s.parentElement;
      if (!s) return true;
      const before = s.scrollTop;
      s.scrollTop += Math.max(200, s.clientHeight * 0.8);
      return s.scrollTop === before;
    });
    if (atEnd) {
      const more = page.getByRole('button', { name: 'Load more' });
      if (!(await more.isVisible())) break;
      await more.click();
    }
    await page.waitForTimeout(150);
  }
  await target.scrollIntoViewIfNeeded();
  // Let the scroll and the virtual rows settle (rows are recycled while scrolling): same box twice in a row.
  let last = '';
  for (let i = 0; i < 20; i++) {
    const box = JSON.stringify(await target.boundingBox());
    if (box === last) break;
    last = box;
    await page.waitForTimeout(150);
  }
}

/**
 * Selects the row `name` and checks it is the selected one: the list can shift under the pointer (virtual rows recycled while
 * scrolling, new documents arriving while the folder polls), so a blind click may hit a neighbour.
 */
export async function selectRow(page: Page, folderName: string, name: string) {
  await expect(async () => {
    await revealRow(page, folderName, name);
    const r = row(grid(page, folderName), name);
    await r.getByRole('rowheader').click();
    await expect(r).toHaveAttribute('aria-selected', 'true', { timeout: 2000 });
  }).toPass({ timeout: 45_000 });
}

/** Step 2: opens an invoice from Finance / Invoices 2026 on its Records tab (select the row, then Enter: the grid's row action). */
export async function openRecordsTab(page: Page, invoice: string, root?: string) {
  await openInvoicesFolder(page, root);
  await selectRow(page, 'Invoices 2026', invoice);
  await page.keyboard.press('Enter');
  await page.getByRole('tab', { name: 'Records' }).click();
  await expect(page.getByTestId('records-tab')).toBeVisible();
}

/** Declare record, with its confirmation explaining that it is permanent; waits for the Record state. */
export async function declareRecord(page: Page) {
  await page.getByTestId('records-tab').getByRole('button', { name: 'Declare record' }).click();
  const dialog = page.getByRole('dialog', { name: /Declare .* a record/ });
  await expect(dialog.getByText('This is permanent')).toBeVisible();
  await expectNoAxeViolations(page, 'declare record confirmation');
  await dialog.getByRole('button', { name: 'Declare record' }).click();
  await expect(page.getByTestId('records-reason')).toContainText('Record: content frozen');
}

/** Step 3: Records -> Legal holds -> New with a folder scope (picked in the tree); returns once the hold is listed. */
export async function createHold(page: Page, name: string, path: string[], root = 'Acme Corp') {
  await nav(page).getByRole('link', { name: 'Legal holds' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Legal holds' })).toBeVisible();
  await page.getByRole('button', { name: 'New legal hold' }).click();
  const dialog = page.getByRole('dialog', { name: 'New legal hold' });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill(name);
  for (const folder of path.slice(0, -1)) {
    const r = dialog.getByRole('row', { name: folder, exact: true });
    await r.focus();
    await page.keyboard.press('ArrowRight');
  }
  await dialog.getByRole('row', { name: path[path.length - 1], exact: true }).click();
  await expect(dialog.getByRole('list', { name: 'Folders' })).toContainText(path[path.length - 1]!);
  await expectNoAxeViolations(page, 'new legal hold');
  await dialog.getByRole('button', { name: 'Create hold' }).click();
  await expect(page.getByText(new RegExp(`Legal hold “${name}” created: \\d+ documents held`)).first()).toBeVisible();
  void root;
  const hold = page.getByRole('row').filter({ hasText: name });
  await expect(hold).toBeVisible();
  return hold;
}

/** Releases the hold (a reason is required). */
export async function releaseHold(page: Page, name: string, reason: string) {
  await page.getByRole('button', { name: `Release ${name}` }).click();
  const dialog = page.getByRole('dialog', { name: /^Release/ });
  await dialog.getByRole('button', { name: 'Release', exact: true }).click();
  await expect(dialog.getByText('A reason is required.')).toBeVisible();
  await dialog.getByRole('textbox', { name: /Reason for the release/ }).fill(reason);
  await dialog.getByRole('button', { name: 'Release', exact: true }).click();
  await expect(page.getByText(`Legal hold “${name}” released`).first()).toBeVisible();
}

/** Step 4 (alice): the held document is selected in the folder: Delete is disabled and the reason is visible text. */
export async function expectDeleteBlocked(page: Page, invoice: string, reason: RegExp) {
  await selectRow(page, 'Invoices 2026', invoice);
  const del = page.getByRole('button', { name: 'Delete', exact: true });
  await expect(del).toBeDisabled();
  await expect(page.getByTestId('bulk-reason')).toHaveText(reason);
  await expect(del).toHaveAccessibleDescription(reason);
  await expectNoAxeViolations(page, 'delete disabled under legal hold');
}

/** An API call from inside the page (same origin, session and CSRF cookies); Node and `page.request` do not resolve `*.localhost`. */
export async function apiFromPage(page: Page, method: string, path: string): Promise<{ status: number; json: { code?: string; holds?: Array<{ name: string }> } | null }> {
  return page.evaluate(
    async ({ method, path }) => {
      const csrf = /(?:^|; )dms_csrf=([^;]*)/.exec(document.cookie)?.[1];
      const res = await fetch(path, { method, credentials: 'same-origin', headers: csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {} });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    { method, path },
  );
}

/** The id of the document open in the viewer (`/documents/<id>`). */
export const documentIdOf = (page: Page) => /\/documents\/([^/?#]+)/.exec(page.url())?.[1] ?? '';
