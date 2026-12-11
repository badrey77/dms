import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations, gotoBrowse } from '../support/phase1';
import {
  chooseCompact,
  downloadOriginal,
  expectHome,
  expectPageRendered,
  firstRowHeight,
  pagesRegion,
  restoreV1,
  smoothScrollTo,
  textViewAndFind,
} from '../support/phase3';

/**
 * Phase 3 demo script (MASTER_PLAN, Phase 3, steps 2–7) in a real browser against the running compose stack:
 * `pnpm demo:phase3`, then `pnpm demo:verify 3`.
 *
 * Seed (CORE stream, T3.90): a 120-page "Annual report" PDF whose text contains "revenue", and ACME INV-4471 with
 * v1 and v2. The documents are found by an API walk from /folders/root (names matching /Annual report/i and
 * /INV-4471/), or named exactly with DMS_DEMO_REPORT_DOC / DMS_DEMO_INVOICE_DOC. alice signs in through Keycloak
 * (password "demo"). The script is re-runnable: restore adds one more version each run, and alice's checkout and
 * density are put back at the end.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const authDir = fileURLToPath(new URL('../../test-results-demo/.auth/', import.meta.url));
const statePath = `${authDir}acme-alice.json`;
const REPORT_MATCH = process.env.DMS_DEMO_REPORT_DOC ?? /Annual report/i;
const INVOICE_MATCH = process.env.DMS_DEMO_INVOICE_DOC ?? /INV-4471/;
const FIND_TERM = 'revenue';

interface Child {
  id: string;
  kind: 'folder' | 'document';
  name: string;
  pageCount?: number | null;
  currentVersionNo?: number | null;
}
interface Found {
  id: string;
  name: string;
  pageCount: number;
  currentVersionNo: number;
}

const matches = (name: string, m: string | RegExp) => (typeof m === 'string' ? name === m : m.test(name));

/** Breadth-first walk of the folders alice can see until a document matches. */
async function findDocument(api: APIRequestContext, match: string | RegExp): Promise<Found> {
  const root = await api.get(`${acme}/api/v1/folders/root`);
  expect(root.ok(), `GET /folders/root: ${root.status()}`).toBe(true);
  const queue: string[] = [(await root.json()).id];
  while (queue.length) {
    const id = queue.shift()!;
    let cursor: string | null = null;
    do {
      const res = await api.get(`${acme}/api/v1/folders/${id}/children`, { params: { limit: 200, ...(cursor ? { cursor } : {}) } });
      expect(res.ok(), `GET /folders/${id}/children: ${res.status()}`).toBe(true);
      const page = (await res.json()) as { items: Child[]; nextCursor?: string | null };
      for (const c of page.items) {
        if (c.kind === 'folder') queue.push(c.id);
        else if (matches(c.name, match)) return { id: c.id, name: c.name, pageCount: c.pageCount ?? 0, currentVersionNo: c.currentVersionNo ?? 1 };
      }
      cursor = page.nextCursor ?? null;
    } while (cursor);
  }
  throw new Error(`No document matching ${String(match)} is visible to alice`);
}

async function pageText(api: APIRequestContext, docId: string, version: number, pageNo = 1) {
  const res = await api.get(`${acme}/api/v1/documents/${docId}/pages/${pageNo}/text`, { params: { version } });
  expect(res.ok(), `GET …/pages/${pageNo}/text?version=${version}: ${res.status()}`).toBe(true);
  return ((await res.json()) as { text: string }).text;
}

async function keycloakSignIn(page: Page) {
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await page.locator('#username').fill('alice');
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 3 demo', () => {
  let context: BrowserContext;
  let a: Page;
  let report: Found;
  let invoice: Found;
  const docUrl = (d: Found) => `${acme}/documents/${d.id}`;

  test.beforeAll(async ({ browser }) => {
    mkdirSync(authDir, { recursive: true });
    context = await browser.newContext({ acceptDownloads: true });
    a = await context.newPage();
    await a.goto(acme + '/');
    await keycloakSignIn(a);
    await context.storageState({ path: statePath });
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test('setup: find the Annual report and INV-4471 through the API', async () => {
    report = await findDocument(a.request, REPORT_MATCH);
    invoice = await findDocument(a.request, INVOICE_MATCH);
    expect(report.pageCount, `${report.name} page count`).toBeGreaterThanOrEqual(100);
    expect(invoice.currentVersionNo, `${invoice.name} versions`).toBeGreaterThanOrEqual(2);
  });

  test('step 2: page 1 of the report in under 1.5 s (pdf.js, range requests); smooth scroll to page 100', async () => {
    await a.goto(acme + '/');
    const start = Date.now();
    await a.goto(docUrl(report));
    await expectPageRendered(a, report.name, 1, report.pageCount);
    const ms = Date.now() - start;
    console.log(`first page rendered in ${ms} ms (navigation included)`);
    expect(ms).toBeLessThan(1500);
    await expect(pagesRegion(a, report.name)).toHaveAttribute('data-render-mode', 'pdf');
    await expectNoAxeViolations(a, 'viewer, PDF pages');
    await smoothScrollTo(a, report.name, 100, report.pageCount);
  });

  test('step 3: Text view, then Both; find "revenue" → "1 of N", hits on page and text, Enter → "2 of N"', async () => {
    await a.goto(docUrl(report));
    await expectPageRendered(a, report.name, 1, report.pageCount);
    const n = await textViewAndFind(a, report.name, FIND_TERM, new RegExp(FIND_TERM, 'i'));
    console.log(`"${FIND_TERM}": ${n} matches`);
  });

  test('step 4: Download ▾ → Original; Activity shows "Downloaded"', async () => {
    await a.goto(docUrl(report));
    await downloadOriginal(a);
  });

  test('step 5: INV-4471 → Versions → v1 → Restore as new version; the new version has v1\'s content', async () => {
    const current = (await findDocument(a.request, invoice.name)).currentVersionNo;
    await a.goto(docUrl(invoice));
    await expect(a.getByTestId('current-version')).toHaveText(`v${current}`);
    await restoreV1(a, current + 1);
    const [v1, restored, previous] = await Promise.all([
      pageText(a.request, invoice.id, 1),
      pageText(a.request, invoice.id, current + 1),
      pageText(a.request, invoice.id, current),
    ]);
    expect(restored).toBe(v1);
    console.log(`v${current + 1} text equals v1; differs from v${current}: ${restored !== previous}`);
  });

  test('step 6: check out INV-4471; Home lists recently viewed and checked out by me', async () => {
    await a.goto(docUrl(invoice));
    await a.getByRole('button', { name: 'Check out' }).click();
    await expect(a.getByRole('button', { name: 'Check in…' })).toBeVisible();
    await expectHome(a, [report.name, invoice.name], invoice.name);
    // Put the lock back so the script can run again.
    await a.goto(docUrl(invoice));
    await a.getByRole('button', { name: 'Cancel checkout' }).click();
    await expect(a.getByRole('button', { name: 'Check out' })).toBeEnabled();
  });

  test('step 7: Preferences → Compact applies without a reload and persists after sign-out / sign-in', async () => {
    await gotoBrowse(a);
    const before = await firstRowHeight(a, 'Contents of Acme Corp');
    await chooseCompact(a);
    await gotoBrowse(a);
    const after = await firstRowHeight(a, 'Contents of Acme Corp');
    expect(before - after).toBeGreaterThanOrEqual(7);

    await a.evaluate(() => localStorage.removeItem('dms.preferences'));
    await a.getByRole('button', { name: /, account menu$/ }).click();
    await a.getByRole('menuitem', { name: 'Sign out' }).click();
    await a.goto(acme + '/browse');
    await keycloakSignIn(a);
    await expect(a.locator('html')).toHaveAttribute('data-density', 'compact');
    await gotoBrowse(a);
    expect(await firstRowHeight(a, 'Contents of Acme Corp')).toBe(after);

    // Back to Comfortable for the next run.
    const res = await a.request.patch(`${acme}/api/v1/me/preferences`, {
      data: { density: 'comfortable' },
      headers: { 'X-CSRF-Token': (await context.cookies(acme)).find((c) => c.name === 'dms_csrf')?.value ?? '' },
    });
    expect(res.ok(), `PATCH /me/preferences: ${res.status()}`).toBe(true);
  });
});
