import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations } from '../support/phase1';
import { openTask, openTasks } from '../support/phase12';
import { bell, delegateTo, openBell } from '../support/phase13';

/**
 * Phase 13 demo script (docs/demo/phase-13.md) in a real browser against the running compose stack: `pnpm demo:phase13`, then
 * `pnpm demo:verify 13`. Step 1: maria's Mine shows "Manager approval INV-5100", due in 2 days. Step 2: the clock moves ahead (first
 * 48 h 30 min: **Overdue**, then +3 days: **Escalated** to the AP leads, so bob has it in his Queue). Step 3: Mailpit (http://localhost:8025)
 * has the "Task escalated: Manager approval INV-5100" email. Step 4: the bell lists the notifications with links to the task; Mark all read.
 * Step 5: maria delegates the task to alice: it leaves maria's inbox and arrives in alice's, who opens the document through the workflow
 * grant although Finance / Manager review is not shared with her.
 *
 * Re-runnable: the first thing the script does is `node tools/demo/phase13.mjs --only` (a fresh run of INV-5100, due in 2 days: what the
 * seed does when run again) and `node tools/demo/clock.mjs reset`; the clock is reset again at the end. Playwright's `page.request` cannot
 * resolve `*.localhost`, and the clock route needs a signed-in session, so the clock is moved with the same `tools/demo/clock.mjs` that
 * `pnpm demo:clock` runs (spawned with the current node). Mailpit is read from the test process (`localhost:8025`), only messages newer than
 * the start of the run count. Credentials: maria, bob and alice, password `demo`. The API side is `tools/demo/phase13-probe.mjs`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025';
const TASK = 'Manager approval INV-5100';
const tool = (name: string) => fileURLToPath(new URL(`../../../../tools/demo/${name}`, import.meta.url));
const clock = (arg: string) => execFileSync(process.execPath, [tool('clock.mjs'), arg], { stdio: 'pipe', timeout: 120_000 });
const startedAt = Date.now() - 5000;

async function keycloak(page: Page, username: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await keycloak(page, username);
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
  return { context, page };
}

/** Reloads the page until `check` holds (the worker and the stream finish in the background). */
async function eventually(page: Page, check: () => Promise<void>, timeout = 90_000) {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      await check();
      return;
    } catch (e) {
      if (Date.now() > until) throw e;
      await page.waitForTimeout(2000);
      await page.reload();
    }
  }
}

interface MailpitMessage { ID: string; Subject: string; Created: string; To: Array<{ Address: string }> }

test.describe.configure({ mode: 'serial' });

test.describe('Phase 13 demo', () => {
  let maria: { context: BrowserContext; page: Page };
  let bob: { context: BrowserContext; page: Page };
  let alice: { context: BrowserContext; page: Page };
  let taskUrl = '';

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    // A fresh run of INV-5100 due in 2 days and the real clock: the state the script starts from, whatever an earlier run left.
    execFileSync(process.execPath, [tool('phase13.mjs'), '--only'], { stdio: 'pipe', timeout: 180_000, env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
    clock('reset');
    maria = await signedIn(browser, 'maria', /^Maria Manager ?, account menu$/);
    bob = await signedIn(browser, 'bob', /^Bob Brown ?, account menu$/);
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
  });
  test.afterAll(async () => {
    try {
      clock('reset');
    } finally {
      await maria?.context.close();
      await bob?.context.close();
      await alice?.context.close();
    }
  });

  test('step 1: maria has "Manager approval INV-5100", due in 2 days and on time', async () => {
    const page = maria.page;
    await openTasks(page, 'Mine');
    const mine = page.getByRole('grid', { name: 'Mine' });
    await expect(mine.getByText(TASK)).toBeVisible();
    await expect(mine.getByText(/Due in 2 days/)).toBeVisible();
    await expectNoAxeViolations(page, 'task inbox, on time');
    await openTask(page, TASK);
    taskUrl = page.url();
    await expect(page.getByText(/Due in 2 days/)).toBeVisible();
  });

  test('step 2: the clock moves ahead: Overdue, then Escalated to the AP leads who get the task', async () => {
    test.setTimeout(180_000);
    const page = maria.page;
    clock('+2910m'); // 48 h 30 min: past the due date, before the escalation (1 h after it)
    await eventually(page, async () => {
      await openTasks(page, 'Mine');
      await expect(page.getByRole('grid', { name: 'Mine' }).getByText(/^Overdue 1 hour$/)).toBeVisible({ timeout: 4000 });
    });
    await expectNoAxeViolations(page, 'task inbox, overdue');
    clock('+3d');
    await eventually(page, async () => {
      await openTasks(page, 'Mine');
      await expect(page.getByRole('grid', { name: 'Mine' }).getByText(/^Escalated · overdue 1 day$/)).toBeVisible({ timeout: 4000 });
    });
    await expect(page.getByRole('grid', { name: 'Mine' }).getByText('Escalated to AP leads')).toBeVisible();
    await expectNoAxeViolations(page, 'task inbox, escalated');
    await openTask(page, TASK);
    await expect(page.getByText(/Escalated to AP leads on/)).toBeVisible();
    await expectNoAxeViolations(page, 'task detail, escalated');

    // Bob (group AP leads) has it in his Queue and can open it although the folder is not shared with him.
    await eventually(bob.page, async () => {
      await openTasks(bob.page, 'Queue');
      await expect(bob.page.getByRole('grid', { name: 'Queue' }).getByText(TASK)).toBeVisible({ timeout: 4000 });
    });
    await openTask(bob.page, TASK);
    await expect(bob.page.getByTestId('task-document')).toBeVisible();
  });

  test('step 3: Mailpit has the "Task escalated" email', async () => {
    test.setTimeout(120_000);
    const url = `${MAILPIT}/api/v1/search?query=${encodeURIComponent('subject:"Task escalated"')}`;
    let found: MailpitMessage | undefined;
    await expect
      .poll(
        async () => {
          const res = await fetch(url);
          const body = (await res.json()) as { messages?: MailpitMessage[] };
          found = (body.messages ?? []).find((m) => m.Subject.includes(`Task escalated: ${TASK}`) && Date.parse(m.Created) >= startedAt);
          return !!found;
        },
        { timeout: 90_000, intervals: [2000] },
      )
      .toBe(true);
    expect(found!.Subject).toBe(`Task escalated: ${TASK}`);
  });

  test('step 4: the bell shows unread notifications that link to the task; Mark all read', async () => {
    const page = maria.page;
    await page.goto(acme + '/');
    await expect(page.getByTestId('notification-badge')).toBeVisible({ timeout: 60_000 });
    await openBell(page);
    const popover = page.getByTestId('notification-popover');
    await expect(popover.getByRole('link', { name: /Task escalated: Manager approval INV-5100/ }).first()).toHaveAttribute('href', /\/tasks\//);
    await expectNoAxeViolations(page, 'notification bell');
    // Opening one goes to the task and marks it read.
    await popover.getByRole('link', { name: /Task escalated: Manager approval INV-5100/ }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: TASK })).toBeVisible();
    await openBell(page);
    await page.getByTestId('notification-popover').getByRole('button', { name: 'Mark all read' }).click();
    await expect(page.getByTestId('notification-badge')).toHaveCount(0);
    await expect(bell(page)).toHaveAccessibleName('Notifications');
  });

  test('step 5: Delegate… to alice; she opens the document through the workflow grant', async () => {
    test.setTimeout(120_000);
    const page = maria.page;
    await page.goto(taskUrl);
    await expect(page.getByRole('heading', { level: 1, name: TASK })).toBeVisible();
    await delegateTo(page, 'alice', /Alice/, 'Please take this one');
    await openTasks(page, 'Mine');
    await expect(page.getByRole('grid', { name: 'Mine' }).getByText(TASK)).toHaveCount(0);

    await eventually(alice.page, async () => {
      await openTasks(alice.page, 'Mine');
      await expect(alice.page.getByRole('grid', { name: 'Mine' }).getByText(TASK)).toBeVisible({ timeout: 4000 });
    });
    await openTask(alice.page, TASK);
    await expect(alice.page.getByText('Delegated by Maria Manager')).toBeVisible();
    await expect(alice.page.getByTestId('task-document').getByRole('img').first()).toBeVisible({ timeout: 60_000 });
    // The document page itself opens too (grant: read metadata and content), although the folder is not shared with her.
    await alice.page.getByTestId('task-detail').getByRole('link', { name: /INV-5100/ }).first().click();
    await expect(alice.page.getByRole('heading', { level: 1, name: /INV-5100/ })).toBeVisible();
  });
});
