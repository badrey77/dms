import { expect, type Page } from '@playwright/test';

/**
 * Phase 13 journey steps (MASTER_PLAN Phase 13 demo script) shared by the mock-mode spec (`e2e/phase13.spec.ts`) and the real-stack demo
 * (`e2e/demo/phase13.demo.ts`). Roles and visible text only.
 */

export const bell = (page: Page) => page.getByTestId('notification-bell');

/** Opens the bell popover (the list of the latest notifications). */
export async function openBell(page: Page) {
  await bell(page).click();
  await expect(page.getByTestId('notification-popover')).toBeVisible();
}

/** Delegates the task open in the detail page to a user found by name; waits for the inbox. */
export async function delegateTo(page: Page, search: string, optionName: RegExp, comment?: string) {
  await page.getByTestId('delegate').click();
  const dialog = page.getByTestId('delegate-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Delegate to' }).fill(search);
  await page.getByRole('option', { name: optionName }).click();
  if (comment) await dialog.getByRole('textbox', { name: 'Comment (optional)' }).fill(comment);
  await page.getByRole('button', { name: 'Delegate', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
}
