import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import { bell, delegateTo, openBell } from './support/phase13';
import { openTask, openTasks } from './support/phase12';

/**
 * Phase 13 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase12`): the bell and its settings, the SLA states (knob
 * `dms.mock.workflow.sla=escalated`), Delegate… and Approve selected. The real clock, Mailpit and the workflow grant are real-stack only
 * (`pnpm demo:verify 13`). axe runs on every new screen.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase12');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(
    page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) }),
  ).toBeVisible();
}

test('the bell: unread badge, links to the task, Mark all read, settings', async ({ page }) => {
  await signInAs(page, 'Maria Garcia');
  await expect(page.getByTestId('notification-badge')).toBeVisible();
  await openBell(page);
  await expectNoAxeViolations(page, 'notification bell');
  const popover = page.getByTestId('notification-popover');
  await expect(popover.getByRole('link', { name: /Task overdue: Manager approval INV-4790/ })).toHaveAttribute('href', /\/tasks\//);
  await popover.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByTestId('notification-badge')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(bell(page)).toHaveAccessibleName('Notifications');
  await expect(bell(page)).toBeFocused();

  await page.getByRole('button', { name: /^Maria Garcia ?, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Notification settings' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Notification settings' })).toBeVisible();
  await expectNoAxeViolations(page, 'notification settings');
  const box = page.getByRole('checkbox', { name: 'A task is assigned to me' });
  await page.getByText('A task is assigned to me').click();
  await expect(box).not.toBeChecked();
  await expect(page.getByText('Notification settings saved').first()).toBeVisible();
});

test('SLA states read as text; Delegate… moves the task to alice; Approve selected shows results', async ({ page, context }) => {
  test.setTimeout(90_000);
  await context.addInitScript(() => localStorage.setItem('dms.mock.workflow.sla', 'escalated'));
  await signInAs(page, 'Maria Garcia');
  await openTasks(page, 'Mine');
  const grid = page.getByRole('grid', { name: 'Mine' });
  await expect(grid.getByText(/Escalated · overdue/)).toBeVisible();
  await expect(grid.getByText('Escalated to AP leads')).toBeVisible();
  await expectNoAxeViolations(page, 'task inbox with an escalated task');

  await openTask(page, 'Manager approval INV-4790');
  await expect(page.getByText(/Escalated to AP leads on/)).toBeVisible();
  await expectNoAxeViolations(page, 'task detail escalated');
  await delegateTo(page, 'alice', /Alice/, 'on leave');
  await expect(page.getByText(/delegated to Alice/)).toBeVisible();
  await expect(page.getByText('Nothing assigned to you')).toBeVisible();

  // Alice has it now (and her own queue task): bulk approve it from Mine.
  await signInAs(page, 'Alice Martin');
  await openTasks(page, 'Mine');
  const mine = page.getByRole('grid', { name: 'Mine' });
  await expect(mine.getByText('Manager approval INV-4790')).toBeVisible();
  await mine.getByRole('checkbox').nth(1).check({ force: true });
  await page.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expectNoAxeViolations(page, 'bulk approve dialog');
  await page.getByRole('button', { name: 'Approve 1 task' }).click();
  await expect(page.getByTestId('bulk-results').getByText('1 approved, 0 failed')).toBeVisible();
  await expectNoAxeViolations(page, 'bulk approve results');
});
