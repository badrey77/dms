import { expect, type Page } from '@playwright/test';
import { activityActions, expectNoAxeViolations } from './phase1';

/**
 * Phase 3 journey steps (MASTER_PLAN Phase 3 demo script), shared by the real-stack demo spec
 * (`e2e/demo/phase3.demo.ts`, `pnpm demo:verify 3`) and the mock-mode spec (`e2e/phase3.spec.ts`).
 */

export const pagesRegion = (page: Page, docName: string) => page.getByRole('region', { name: `Pages of ${docName}` });
export const textRegion = (page: Page, docName: string) => page.getByRole('region', { name: `Text of ${docName}` });

/** The rendered content (pdf.js canvas or page image) of page `n`. */
export const pageContent = (page: Page, docName: string, n: number, count: number) =>
  pagesRegion(page, docName).getByRole('img', { name: `Page ${n} of ${count}, ${docName}` });

/** Waits until page `n` has pixels (canvas rendered by pdf.js, or image decoded). */
export async function expectPageRendered(page: Page, docName: string, n: number, count: number, timeout = 15_000) {
  const el = pageContent(page, docName, n, count);
  await expect(el).toBeVisible({ timeout });
  await expect
    .poll(
      () =>
        el.evaluate((node) =>
          node instanceof HTMLImageElement ? node.complete && node.naturalWidth > 0 : (node as HTMLElement).dataset.rendered === 'true',
        ),
      { timeout },
    )
    .toBe(true);
}

/**
 * Step 2b: scrolls the page column smoothly (one step per animation frame) down to page `target`, records frame
 * gaps, then checks page `target` rendered and that only a handful of pages are in the DOM (virtualisation).
 */
export async function smoothScrollTo(page: Page, docName: string, target: number, count: number) {
  const metrics = await pagesRegion(page, docName).evaluate(
    async (el, { target, count }) => {
      const content = el.firstElementChild as HTMLElement;
      const goal = (content.scrollHeight * (target - 1)) / count + 40;
      const gaps: number[] = [];
      const maxRendered: number[] = [];
      const steps = 90;
      let last = performance.now();
      for (let i = 1; i <= steps; i++) {
        await new Promise<void>((r) =>
          requestAnimationFrame(() => {
            const now = performance.now();
            gaps.push(now - last);
            last = now;
            el.scrollTop = (goal * i) / steps;
            maxRendered.push(el.querySelectorAll('[data-page]').length);
            r();
          }),
        );
      }
      gaps.sort((a, b) => a - b);
      return { p95: gaps[Math.floor(gaps.length * 0.95)]!, max: gaps.at(-1)!, maxPages: Math.max(...maxRendered) };
    },
    { target, count },
  );
  console.log(`scroll to page ${target}: frame gap p95 ${metrics.p95.toFixed(1)} ms, max ${metrics.max.toFixed(1)} ms, max pages in DOM ${metrics.maxPages}`);
  await expect(page.getByTestId('page-indicator')).toHaveText(new RegExp(`^Page (${target - 1}|${target}|${target + 1}) of ${count}$`));
  await expectPageRendered(page, docName, target, count);
  expect(metrics.maxPages, 'virtualised: only visible pages + buffer in the DOM').toBeLessThanOrEqual(6);
  expect(metrics.p95, 'smooth scrolling (p95 frame gap)').toBeLessThan(100);
  return metrics;
}

/** Step 3: Text view shows selectable text; Both + Find "revenue" → "1 of N", hits on page and text; Enter → 2 of N. */
export async function textViewAndFind(page: Page, docName: string, term: string, expectText: RegExp) {
  await page.getByRole('radio', { name: 'Text', exact: true }).click();
  const text = textRegion(page, docName);
  await expect(text).toBeVisible();
  const line = text.getByText(expectText).first();
  await expect(line).toBeVisible({ timeout: 15_000 });
  await line.click({ clickCount: 3 });
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toMatch(expectText);
  await expectNoAxeViolations(page, 'viewer, Text view');

  await page.getByRole('radio', { name: 'Both', exact: true }).click();
  await expect(pagesRegion(page, docName)).toBeVisible();
  const find = page.getByRole('searchbox', { name: 'Find in document' });
  await find.fill(term);
  const status = page.getByTestId('find-status');
  await expect(status).toHaveText(/^1 of \d+$/, { timeout: 30_000 });
  const count = Number(/of (\d+)/.exec((await status.textContent()) ?? '')![1]);
  expect(count).toBeGreaterThan(1);
  await expect(pagesRegion(page, docName).getByTestId('page-hit').first()).toBeVisible();
  await expect(text.locator('mark[data-active="true"]')).toHaveText(new RegExp(term, 'i'));
  await expectNoAxeViolations(page, 'viewer, Both view with find');
  await find.press('Enter');
  await expect(status).toHaveText(`2 of ${count}`);
  await find.press('Shift+Enter');
  await expect(status).toHaveText(`1 of ${count}`);
  return count;
}

/** Step 4: Download ▾ → Original → a file downloads; the Activity tab shows "Downloaded". */
export async function downloadOriginal(page: Page) {
  await page.getByRole('button', { name: 'Download', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Download' });
  await expect(menu).toBeVisible();
  await expectNoAxeViolations(page, 'download menu');
  const download = page.waitForEvent('download');
  await menu.getByRole('menuitem', { name: /^Original/ }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.pdf$/i);
  const actions = await activityActions(page);
  expect(actions[0], actions.join(', ')).toBe('Downloaded');
  return file;
}

/** Step 5: Versions tab → v1 → Restore as new version → confirm → v<n+1> is current. */
export async function restoreV1(page: Page, expectNew: number) {
  await page.getByRole('tab', { name: 'Versions' }).click();
  await page.getByRole('link', { name: /^v1 ?, view this version$/ }).click();
  await expect(page.getByText('Viewing v1, not current')).toBeVisible();
  await page.getByRole('button', { name: 'Restore as new version (v1)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore v1 as a new version?' });
  await expect(dialog).toBeVisible();
  await expectNoAxeViolations(page, 'restore dialog');
  await dialog.getByRole('button', { name: `Restore as v${expectNew}` }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('current-version')).toHaveText(`v${expectNew}`);
}

/** Step 6: Home lists the documents viewed above and the checked-out one. */
export async function expectHome(page: Page, recent: Array<string | RegExp>, checkedOut: string | RegExp) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  const recentList = page.getByRole('region', { name: 'Recently viewed' });
  for (const name of recent) await expect(recentList.getByRole('link', { name })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Checked out by me' }).getByRole('link', { name: checkedOut })).toBeVisible();
  await expectNoAxeViolations(page, 'home');
}

/** Step 7: avatar → Preferences → Density: Compact → applied at once. */
export async function chooseCompact(page: Page) {
  await page.getByRole('button', { name: /, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Preferences' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeVisible();
  await expectNoAxeViolations(page, 'preferences');
  const density = page.getByRole('radiogroup', { name: 'Density' });
  // React Aria keeps the native radio visually hidden: pick it by its visible label, like a user.
  await density.getByText('Compact', { exact: true }).click();
  await expect(density.getByRole('radio', { name: /^Compact/ })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');
  await expect(page.getByText('Preferences saved')).toBeVisible();
}

/** Height in px of the first data row of a grid (density check). */
export async function firstRowHeight(page: Page, gridName: string) {
  const r = page.getByRole('grid', { name: gridName }).getByRole('row').nth(1);
  await expect(r).toBeVisible();
  return Math.round((await r.boundingBox())!.height);
}
