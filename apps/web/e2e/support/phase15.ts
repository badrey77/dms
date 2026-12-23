import { expect, type Page } from '@playwright/test';
import { expectNoAxeViolations, gotoBrowse, grid, openRow } from './phase1';
import { selectRow } from './phase14';

/**
 * Phase 15 journey steps (MASTER_PLAN Phase 15 demo script) shared by the mock-mode spec (`e2e/phase15.spec.ts`) and the real-stack demo
 * (`e2e/demo/phase15.demo.ts`). Roles and visible text only.
 */
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

/** Step 1: Records -> Retention due; the held invoice is listed as excluded; select what the filter shows and propose it. Returns the batch code. */
export async function proposeDue(page: Page, opts: { search?: string; heldReason: string }): Promise<string> {
  await nav(page).getByRole('link', { name: 'Retention due' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Retention due' })).toBeVisible();
  if (opts.search) await page.getByRole('textbox', { name: 'Search by name' }).fill(opts.search);
  await expect(page.getByText(opts.heldReason).first()).toBeVisible();
  await expect(page.getByTestId('due-totals')).toContainText(/\d+ due, \d+ eligible, [1-9]\d* under legal hold/);
  await expectNoAxeViolations(page, 'retention due');
  await page.getByRole('checkbox', { name: 'Select All' }).check({ force: true });
  await page.getByRole('button', { name: /^Create disposition batch \(\d+\)$/ }).click();
  const created = page.getByRole('link', { name: /^Open batch DB-/ });
  await expect(created).toBeVisible();
  // The held document was selected too: it is reported as skipped, with the hold name.
  await expect(page.getByTestId('skipped-list')).toContainText(opts.heldReason);
  await expectNoAxeViolations(page, 'batch created with skipped documents');
  const code = /DB-[A-Z0-9]{6}/.exec((await created.textContent()) ?? '')?.[0] ?? '';
  expect(code).toMatch(/^DB-/);
  await created.click();
  return code;
}

/** Optional: the dry-run sweep reports the same exclusions and changes nothing. */
export async function dryRunSweep(page: Page, heldReason: string) {
  await nav(page).getByRole('link', { name: 'Retention due' }).click();
  await page.getByRole('button', { name: 'Run sweep (dry run)' }).click();
  const dialog = page.getByRole('dialog', { name: /Retention sweep/ });
  await dialog.getByRole('button', { name: 'Run the dry run' }).click();
  await expect(dialog.getByTestId('sweep-result')).toContainText(heldReason);
  await expectNoAxeViolations(page, 'sweep dry run');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
}

/** Step 2: Approve needs the typed code (disabled until it matches), then the batch runs to Done. */
export async function approveByTyping(page: Page, code: string) {
  await expect(page.getByTestId('batch-detail')).toBeVisible();
  await expect(page.getByTestId('batch-status')).toHaveText('Pending approval');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Approve batch ${code}` });
  const confirm = dialog.getByRole('button', { name: 'Approve and destroy' });
  await expect(confirm).toBeDisabled();
  await expectNoAxeViolations(page, 'approve dialog');
  const field = dialog.getByRole('textbox', { name: `Type ${code} to confirm` });
  await field.fill('approve');
  await expect(confirm).toBeDisabled();
  await field.fill(code);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByText(`Batch ${code} approved`).first()).toBeVisible();
  await expect(page.getByTestId('batch-status')).toHaveText('Done', { timeout: 90_000 });
  const log = page.getByTestId('batch-log');
  await expect(log).toContainText('Approved');
  await expect(log).toContainText('Batch done');
  await expectNoAxeViolations(page, 'finished batch');
}

/** Step 3: a destroyed document opened from Browse: "Disposed" pill, stub, certificate, actions disabled with the reason. `folders` are opened from Invoices 2026. */
export async function openDisposed(page: Page, name: string, folders: string[] = [], root = 'Acme Corp') {
  await gotoBrowse(page);
  await openRow(page, root, 'Finance');
  await openRow(page, 'Finance', 'Invoices 2026');
  let current = 'Invoices 2026';
  for (const f of folders) {
    await openRow(page, current, f);
    current = f;
  }
  await expect(grid(page, current)).toBeVisible();
  await selectRow(page, current, name);
  await expect(grid(page, current).getByRole('row').filter({ hasText: name }).getByText('Disposed', { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('disposed-stub')).toBeVisible();
}

export async function expectDisposedDocument(page: Page, batchCode: string, schedule?: string) {
  const stub = page.getByTestId('disposed-stub');
  await expect(stub.getByTestId('stub-batch')).toHaveText(batchCode);
  if (schedule) await expect(stub).toContainText(schedule);
  await expect(page.getByTestId('records-reason')).toContainText('Disposed: content destroyed');
  await expect(page.getByRole('button', { name: 'Check out' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check out' })).toHaveAccessibleDescription(/Disposed: content destroyed/);
  await page.getByRole('button', { name: 'More actions' }).click();
  const del = page.getByRole('menuitem', { name: /^Delete/ });
  await expect(del).toHaveAttribute('aria-disabled', 'true');
  await expect(del).toContainText('Disposed: content destroyed');
  await page.keyboard.press('Escape');
  await expectNoAxeViolations(page, 'disposed document');
  const download = page.waitForEvent('download');
  await stub.getByRole('button', { name: 'Certificate of destruction' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.pdf$/);
}

/** Step 5 (audrey): filter actor and action, export to CSV (download), verify the chain. */
export async function auditJourney(page: Page, actor: { query: string; option: RegExp }, action: string) {
  await nav(page).getByRole('link', { name: 'Audit' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Audit' })).toBeVisible();
  await expect(page.getByTestId('audit-loaded')).toContainText(/\d+ events loaded/);
  await expectNoAxeViolations(page, 'audit explorer');
  const combo = page.getByRole('combobox', { name: 'Actor' });
  await combo.fill(actor.query);
  await page.getByRole('option', { name: actor.option }).first().click();
  await page.getByRole('textbox', { name: /^Action/ }).fill(action);
  await page.getByRole('button', { name: 'Apply filters' }).click();
  const rows = page.getByRole('grid', { name: 'Audit' }).getByRole('row').filter({ hasText: action });
  await expect(rows.first()).toBeVisible();
  await rows.first().getByRole('rowheader').click();
  await page.keyboard.press('Enter');
  const detail = page.getByRole('dialog', { name: 'Audit event' });
  await expect(detail.getByTestId('audit-json')).toContainText(action);
  await expectNoAxeViolations(page, 'audit event drawer');
  await detail.getByRole('button', { name: 'Close' }).first().click();
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const download = page.waitForEvent('download', { timeout: 90_000 });
  await page.getByRole('button', { name: 'Download CSV' }).click({ timeout: 90_000 });
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
  await page.getByRole('button', { name: 'Verify chain' }).click();
  await expect(page.getByText('The audit chain is intact')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('verify-result')).toContainText(/\d+ events checked/);
}
