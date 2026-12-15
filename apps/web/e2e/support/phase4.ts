import { expect, type Locator, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './phase1';

/**
 * Phase 4 journey steps (MASTER_PLAN Phase 4 demo script), shared by the real-stack demo spec
 * (`e2e/demo/phase4.demo.ts`, `pnpm demo:verify 4`) and the mock-mode spec (`e2e/phase4.spec.ts`).
 * Selectors use roles and visible text only.
 */

export const INVOICE_FIELDS = [
  { label: 'Invoice no', type: 'Text', required: true, regex: 'INV-\\d+' },
  { label: 'Vendor', type: 'Text' },
  { label: 'Date', type: 'Date', required: true },
  { label: 'Amount', type: 'Money' },
] as const;

export const fieldList = (page: Page) => page.getByRole('list', { name: 'Fields' });

export async function fieldOrder(page: Page): Promise<string[]> {
  return (await fieldList(page).getByTestId('field-label').allTextContents()).map((s) => s.replace(/\s*\*$/, '').trim());
}

async function addField(page: Page, f: (typeof INVOICE_FIELDS)[number]) {
  await page.getByRole('button', { name: 'Add field' }).click();
  const dialog = page.getByRole('dialog', { name: 'New field' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Label/ }).fill(f.label);
  if (f.type !== 'Text') {
    await dialog.getByRole('button', { name: /Type$/ }).click();
    await page.getByRole('option', { name: f.type, exact: true }).click();
  }
  if ('required' in f && f.required) await dialog.getByRole('checkbox', { name: 'Required' }).check({ force: true }); // React Aria: the input is visually hidden
  if ('regex' in f && f.regex) await dialog.getByRole('textbox', { name: /^Pattern/ }).fill(f.regex);
  await dialog.getByRole('button', { name: 'Add field' }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Step 1: Admin → Templates → New: the "Invoice" fields, Amount moved above Date with the keyboard (Alt+↑), save,
 * then Preview shows the form. Returns the template's URL.
 */
export async function createInvoiceTemplate(page: Page, name: string): Promise<string> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Templates' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Templates' })).toBeVisible();
  await expectNoAxeViolations(page, 'admin templates list');
  await page.getByRole('link', { name: 'New template' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New template' })).toBeVisible();
  await page.getByRole('textbox', { name: /^Name/ }).fill(name);
  for (const f of INVOICE_FIELDS) await addField(page, f);
  expect(await fieldOrder(page)).toEqual(['Invoice no', 'Vendor', 'Date', 'Amount']);
  await expectNoAxeViolations(page, 'template editor with fields');

  // Keyboard only: focus Amount's reorder handle, Alt+↑.
  const handle = fieldList(page).getByRole('button', { name: 'Reorder Amount' });
  await handle.focus();
  await page.keyboard.press('Alt+ArrowUp');
  expect(await fieldOrder(page)).toEqual(['Invoice no', 'Vendor', 'Amount', 'Date']);
  await expect(handle).toBeFocused();

  await page.getByRole('button', { name: 'Create template' }).click();
  await expect(page.getByRole('heading', { level: 1, name: `Template “${name}”` })).toBeVisible();
  expect(await fieldOrder(page)).toEqual(['Invoice no', 'Vendor', 'Amount', 'Date']);

  await page.getByRole('button', { name: 'Preview' }).click();
  const preview = page.getByRole('dialog', { name: `Preview of “${name}”` });
  await expect(preview).toBeVisible();
  for (const label of ['Invoice no', 'Vendor', 'Amount', 'Date']) await expect(preview.getByLabel(new RegExp(`^${label}`))).toBeVisible();
  await expectNoAxeViolations(page, 'template preview');
  await preview.getByRole('button', { name: 'Close' }).click();
  await expect(preview).toBeHidden();
  return page.url();
}

export const metadataPanel = (page: Page) => page.getByRole('tabpanel', { name: 'Metadata' });

export async function openMetadataTab(page: Page): Promise<Locator> {
  await page.getByRole('tab', { name: 'Metadata' }).click();
  const panel = metadataPanel(page);
  await expect(panel.getByRole('tab', { name: 'Details' })).toBeVisible();
  return panel;
}

/** Template picker → `name`. When the document already has another template, confirms the field mapping dialog. */
export async function chooseTemplate(page: Page, name: string) {
  const panel = metadataPanel(page);
  await panel.getByRole('button', { name: /Template$/ }).click();
  await page.getByRole('option', { name, exact: true }).click();
  const mapping = page.getByRole('dialog', { name: `Change template to “${name}”` });
  // `isVisible` does not wait: give the mapping dialog time to open (the document may already have values).
  const button = panel.getByRole('button', { name: /Template$/ });
  await expect(mapping.or(button.filter({ hasText: name }))).toBeVisible();
  if (await mapping.isVisible()) {
    await expectNoAxeViolations(page, 'template change mapping dialog');
    await mapping.getByRole('button', { name: 'Change template' }).click();
    await expect(mapping).toBeHidden();
  }
  await expect(panel.getByRole('button', { name: /Template$/ })).toContainText(name);
}

/**
 * Step 2: Edit → Invoice no "4471" shows the inline regex error; fix it to INV-4471, set the date and amount, Save.
 */
export async function fillInvoice(page: Page, amount: string) {
  const panel = metadataPanel(page);
  await panel.getByRole('button', { name: 'Edit' }).click();
  const no = panel.getByRole('textbox', { name: /^Invoice no/ });
  await no.fill('4471');
  await no.press('Tab');
  await expect(no).toHaveAttribute('aria-invalid', 'true');
  await expect(no).toHaveAccessibleDescription('Invoice no does not match the expected format (INV-\\d+).');
  await expectNoAxeViolations(page, 'metadata edit with an inline error');
  await no.fill('INV-4471');
  await expect(no).not.toHaveAttribute('aria-invalid');
  await panel.getByLabel(/^Date/).fill('2026-11-02');
  await panel.getByRole('textbox', { name: 'Amount' }).fill(amount);
  await panel.getByRole('button', { name: 'Save' }).click();
  await expect(panel.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(panel.getByText('INV-4471', { exact: true })).toBeVisible();
}

/** Starts editing and changes the amount (does not save). */
export async function editAmount(page: Page, amount: string) {
  const panel = metadataPanel(page);
  await panel.getByRole('button', { name: 'Edit' }).click();
  await panel.getByRole('textbox', { name: 'Amount' }).fill(amount);
}

/** Step 3 (the stale tab): Save → conflict dialog; Compare lists both values; Reload keeps theirs. */
export async function saveIntoConflict(page: Page, theirs: RegExp, mine: RegExp) {
  const panel = metadataPanel(page);
  await panel.getByRole('button', { name: 'Save' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Someone else changed this metadata' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Reload' })).toBeEnabled();
  await expectNoAxeViolations(page, 'conflict dialog');
  await dialog.getByRole('button', { name: 'Compare' }).click();
  const row = dialog.getByTestId('conflict-row-amount');
  await expect(row).toContainText(theirs);
  await expect(row).toContainText(mine);
  await expectNoAxeViolations(page, 'conflict dialog, compare');
  await dialog.getByRole('button', { name: 'Keep their values' }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByRole('button', { name: 'Edit' })).toBeVisible();
  await expect(panel).toContainText(theirs);
}

/** Step 4: tags (autocomplete suggests existing ones, else "Create tag …"). */
export async function addTag(page: Page, name: string) {
  const panel = metadataPanel(page);
  const remove = panel.getByRole('button', { name: `Remove tag ${name}` });
  const input = panel.getByRole('combobox', { name: 'Add tag' });
  await input.fill(name);
  const existing = page.getByRole('option', { name, exact: true });
  const create = page.getByRole('option', { name: `Create tag “${name}”` });
  await expect(existing.or(create)).toBeVisible();
  if (await existing.isVisible()) console.log(`tag "${name}" suggested from existing tags`);
  else console.log(`tag "${name}" created`);
  await existing.or(create).click();
  await expect(remove).toBeVisible();
}

/** Removes a tag when the document has it (re-runnable demo). */
export async function removeTagIfPresent(page: Page, name: string) {
  const remove = metadataPanel(page).getByRole('button', { name: `Remove tag ${name}` });
  if (await remove.isVisible().catch(() => false)) {
    await remove.click();
    await expect(remove).toBeHidden();
  }
}

/** Step 4: Add link… → search by name → type Related. */
export async function linkDocument(page: Page, query: string, targetName: string) {
  const panel = metadataPanel(page);
  await panel.getByRole('button', { name: 'Add link…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Link to another document' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Document' }).fill(query);
  await page.getByRole('option', { name: new RegExp(targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
  await expect(dialog.getByRole('button', { name: /Link type$/ })).toContainText('Related');
  await expectNoAxeViolations(page, 'add link dialog');
  await dialog.getByRole('button', { name: 'Add link' }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByRole('list', { name: 'Links' }).getByRole('link', { name: targetName })).toBeVisible();
}

export async function removeLinkIfPresent(page: Page, targetName: string) {
  const remove = metadataPanel(page).getByRole('button', { name: `Remove link to ${targetName}` });
  while (await remove.first().isVisible().catch(() => false)) {
    const n = await remove.count();
    await remove.first().click();
    await expect(remove).toHaveCount(n - 1);
  }
}

/** Step 5: History lists each change with before → after and who made it. */
export async function expectHistory(page: Page, actor: string, expected: Array<{ action: string; change?: RegExp }>) {
  const panel = metadataPanel(page);
  await panel.getByRole('tab', { name: 'History' }).click();
  const list = panel.getByRole('list', { name: 'Metadata history' });
  await expect(list).toBeVisible();
  for (const e of expected) {
    const item = list.getByRole('listitem').filter({ has: page.getByTestId('history-action').getByText(e.action, { exact: true }) });
    await expect(item.first()).toBeVisible();
    await expect(item.first().getByTestId('history-actor')).toHaveText(actor);
    if (e.change) await expect(list.getByTestId('history-change').filter({ hasText: e.change }).first()).toBeVisible();
  }
  await expectNoAxeViolations(page, 'metadata history');
}
