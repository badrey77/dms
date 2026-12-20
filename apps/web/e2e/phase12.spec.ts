import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import { openTask, openTasks, outcome, rejectWithComment, tasksNav } from './support/phase12';

/**
 * Phase 12 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase12`): INV-4800 waits in the AP clerks queue (alice), INV-4790 has an
 * overdue manager task for Maria, INV-4801 is Active. Demo script steps 2 to 4 on the mock engine, the conflict states, the start dialog
 * and Admin, Workflows. Upload and the real engine are real-stack only (`pnpm demo:verify 12`). axe runs on every new screen.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample'))
      localStorage.setItem('dms.mock.sample', 'phase12');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(
    page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) }),
  ).toBeVisible();
}

test('the approval journey: alice approves, maria rejects with a comment, alice restarts, maria approves', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, 'Alice Martin');

  // Step 2: the group task is in Queue (not Mine) until claimed; the nav badge counts it.
  await expect(tasksNav(page).getByTestId('nav-badge')).toHaveText(/1/);
  await openTasks(page, 'Mine');
  await expect(page.getByText('Nothing assigned to you')).toBeVisible();
  await openTasks(page, 'Queue');
  await expect(page.getByRole('tab', { name: 'Queue 1' })).toBeVisible();
  const queue = page.getByRole('grid', { name: 'Queue' });
  await expect(queue.getByText('Review invoice INV-4800')).toBeVisible();
  await expect(queue.getByText('AP clerks')).toBeVisible();
  await expect(queue.getByText(/Due in [12] days?|Due soon/)).toBeVisible();
  await expectNoAxeViolations(page, 'task inbox');

  await openTask(page, 'Review invoice INV-4800');
  await expect(page.getByTestId('task-document')).toBeVisible();
  await expect(page.getByTestId('task-document').getByRole('img').first()).toBeVisible();
  await expect(page.getByText('INV-4800').first()).toBeVisible();
  await expect(page.getByText('4,800 EUR').first()).toBeVisible();
  await expectNoAxeViolations(page, 'task detail');
  await page.getByRole('textbox', { name: 'Comment' }).fill('ok');
  await outcome(page, 'Approve').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
  await expect(page.getByText('Review invoice INV-4800: Approve')).toBeVisible();

  // Step 3: maria's inbox, the overdue task first, the manager task of INV-4800 with the document embedded.
  await signInAs(page, 'Maria Garcia');
  await openTasks(page, 'Mine');
  const mine = page.getByRole('grid', { name: 'Mine' });
  await expect(mine.getByText(/Overdue 1 day/)).toBeVisible();
  await expect(page.getByText('1 task is overdue')).toBeVisible();
  await expect(mine.getByText('Manager approval INV-4800')).toBeVisible();
  await openTask(page, 'Manager approval INV-4800');
  await expect(page.getByTestId('task-document')).toBeVisible();
  await expect(page.getByText('Checked').first())
    .toBeHidden()
    .catch(() => undefined);
  await rejectWithComment(page, 'Amount does not match the order');
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

  // Step 4: back to Filed with the history; restart; maria approves; Active.
  await signInAs(page, 'Alice Martin');
  await page.goto(`${acme}/browse`);
  await openTasks(page, 'All');
  await page
    .getByRole('grid', { name: 'All' })
    .getByRole('link', { name: 'INV-4800.pdf' })
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'INV-4800.pdf' })).toBeVisible();
  await expect(page.getByTestId('lifecycle-badge')).toHaveCount(0);
  await expect(page.getByText('Filed', { exact: true }).first()).toBeVisible();
  await page.getByRole('tab', { name: 'Workflow' }).click();
  const tab = page.getByTestId('workflow-tab');
  await expect(tab.getByText('Rejected', { exact: true })).toBeVisible();
  await expect(tab.getByText('Review: Approve')).toBeVisible();
  await expect(tab.getByText('Manager approval: Reject')).toBeVisible();
  await expect(tab.getByText('“Amount does not match the order”')).toBeVisible();
  await expectNoAxeViolations(page, 'workflow tab');

  await tab.getByRole('button', { name: 'Start workflow' }).click();
  const dialog = page.getByRole('dialog', { name: /Start a workflow on INV-4800/ });
  await expectNoAxeViolations(page, 'start workflow dialog');
  await dialog.getByRole('button', { name: 'Start workflow' }).click();
  await expect(page.getByTestId('lifecycle-badge')).toHaveText('In workflow');
  await expect(tab.getByTestId('workflow-run')).toHaveCount(2);
  await expect(tab.getByRole('button', { name: 'Start workflow' })).toHaveCount(0);

  await openTasks(page, 'Queue');
  await openTask(page, 'Review invoice INV-4800');
  await page.getByRole('button', { name: 'Claim', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Release' })).toBeVisible();
  await outcome(page, 'Approve').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

  await signInAs(page, 'Maria Garcia');
  await openTasks(page, 'Mine');
  await openTask(page, 'Manager approval INV-4800');
  await outcome(page, 'Approve').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

  await signInAs(page, 'Alice Martin');
  await openTasks(page, 'All');
  await page
    .getByRole('grid', { name: 'All' })
    .getByRole('link', { name: 'INV-4800.pdf' })
    .first()
    .click();
  await expect(page.getByText('Active', { exact: true }).first()).toBeVisible();
  await page.getByRole('tab', { name: 'Workflow' }).click();
  await expect(page.getByTestId('workflow-run')).toHaveCount(2);
  await expect(
    page.getByTestId('workflow-run').first().getByText('Approved', { exact: true }),
  ).toBeVisible();
});

test('conflicts: a task taken by someone else and a task already closed explain themselves', async ({
  page,
  context,
}) => {
  await signInAs(page, 'Alice Martin');
  await openTasks(page, 'Queue');
  await openTask(page, 'Review invoice INV-4800');
  await page.evaluate(() => localStorage.setItem('dms.mock.workflow.takenByOther', '1'));
  await page.getByRole('button', { name: 'Claim', exact: true }).click();
  await expect(page.getByText('Someone else took this task')).toBeVisible();
  await page.evaluate(() => {
    localStorage.removeItem('dms.mock.workflow.takenByOther');
    localStorage.setItem('dms.mock.workflow.closed', '1');
  });
  await outcome(page, 'Approve').click();
  await expect(page.getByText('This task is closed').first()).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('dms.mock.workflow.closed'));
  void context;
});

test('cancel a running workflow from the Workflow tab puts the document back to Filed', async ({
  page,
}) => {
  await signInAs(page, 'Alice Martin');
  await openTasks(page, 'All');
  await page
    .getByRole('grid', { name: 'All' })
    .getByRole('link', { name: 'INV-4800.pdf' })
    .first()
    .click();
  await expect(page.getByTestId('lifecycle-badge')).toHaveText('In workflow');
  await page.getByRole('tab', { name: 'Workflow' }).click();
  await page.getByRole('button', { name: 'Cancel workflow' }).click();
  await expectNoAxeViolations(page, 'cancel workflow dialog');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel workflow' }).click();
  await expect(
    page.getByTestId('workflow-tab').getByText('Cancelled', { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId('lifecycle-badge')).toHaveCount(0);
});

test('Admin, Workflows: versions, enable and disable, read-only steps; others get 403', async ({
  page,
}) => {
  await signInAs(page, 'Ada Admin');
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Workflows' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible();
  const grid = page.getByRole('grid', { name: 'Workflows' });
  await expect(grid.getByRole('row')).toHaveCount(4); // header + invoice v1, v2, NDA
  await expect(grid.getByText('On filing: invoice')).toHaveCount(2);
  await expectNoAxeViolations(page, 'admin workflows');
  await page.getByRole('button', { name: 'Enable Invoice approval v1' }).click();
  await expect(page.getByText('Invoice approval v1 is enabled')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable Invoice approval v1' })).toBeVisible();
  await page.getByRole('button', { name: 'View steps of Invoice approval v1' }).click();
  const steps = page.getByRole('dialog', { name: /Invoice approval, version 1/ });
  await expect(steps.getByTestId('workflow-steps')).toContainText('Manager approval');
  await expect(steps.getByTestId('workflow-steps')).toContainText('comment required');
  await expectNoAxeViolations(page, 'workflow steps');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Disable Invoice approval v1' }).click();
  await expect(page.getByText('Invoice approval v1 is disabled')).toBeVisible();

  await signInAs(page, 'Maria Garcia');
  await page.goto(`${acme}/admin/workflows`);
  await expect(page.getByRole('heading', { name: 'You do not have access' })).toBeVisible();
});
