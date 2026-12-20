import { expect, type Page } from '@playwright/test';

/**
 * Phase 12 journey steps (MASTER_PLAN Phase 12 demo script) shared by the mock-mode spec (`e2e/phase12.spec.ts`) and the real-stack demo
 * (`e2e/demo/phase12.demo.ts`). Roles and visible text only.
 */

export const tasksNav = (page: Page) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Tasks/ });

/** Opens the Tasks inbox on one of its tabs ("Mine", "Queue"); the tab label carries its count ("Queue 1"). */
export async function openTasks(page: Page, tab: 'Mine' | 'Queue' | 'Completed' | 'All') {
  await tasksNav(page).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
  await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
}

/** Opens a task of the current tab by its title. */
export async function openTask(page: Page, title: string) {
  const grid = page.getByRole('grid').first();
  await grid.getByRole('button', { name: `Open ${title}` }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(page.getByTestId('task-detail')).toBeVisible();
}

/** The outcome buttons sit in a group named "Outcomes". */
export const outcome = (page: Page, label: string) =>
  page.getByRole('group', { name: 'Outcomes' }).getByRole('button', { name: label, exact: true });

/** Reject without a comment: the form says why it cannot go on, nothing is sent. Then comment and submit. */
export async function rejectWithComment(page: Page, comment: string) {
  await outcome(page, 'Reject').click();
  await expect(page.getByText('A comment is required to Reject')).toBeVisible();
  await page.getByRole('textbox', { name: 'Comment' }).fill(comment);
  await outcome(page, 'Reject').click();
}
