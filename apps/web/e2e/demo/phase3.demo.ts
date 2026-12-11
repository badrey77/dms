import { expect, test, type BrowserContext, type Page } from '@playwright/test';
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

/**
 * API call from inside the page (same origin, the session cookie and the CSRF cookie): Node's resolver behind
 * `page.request` does not know `*.localhost`, Chromium does.
 */
async function apiCall(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const csrf = /(?:^|; )dms_csrf=([^;]*)/.exec(document.cookie)?.[1];
      const res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    { method, path, body },
  );
}

const matches = (name: string, m: string | RegExp) => (typeof m === 'string' ? name === m : m.test(name));

/** Breadth-first walk of the folders alice can see until a document matches. */
async function findDocument(page: Page, match: string | RegExp): Promise<Found> {
  const root = await apiCall(page, 'GET', '/api/v1/folders/root');
  expect(root.status, 'GET /folders/root').toBe(200);
  const queue: string[] = [(root.json as { id: string }).id];
  while (queue.length) {
    const id = queue.shift()!;
    let cursor: string | null = null;
    do {
      const res = await apiCall(page, 'GET', `/api/v1/folders/${id}/children?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(res.status, `GET /folders/${id}/children`).toBe(200);
      const children = res.json as { items: Child[]; nextCursor?: string | null };
      for (const c of children.items) {
        if (c.kind === 'folder') queue.push(c.id);
        else if (matches(c.name, match)) return { id: c.id, name: c.name, pageCount: c.pageCount ?? 0, currentVersionNo: c.currentVersionNo ?? 1 };
      }
      cursor = children.nextCursor ?? null;
    } while (cursor);
  }
  throw new Error(`No document matching ${String(match)} is visible to alice`);
}

async function pageText(page: Page, docId: string, version: number, pageNo = 1) {
  const res = await apiCall(page, 'GET', `/api/v1/documents/${docId}/pages/${pageNo}/text?version=${version}`);
  expect(res.status, `GET …/pages/${pageNo}/text?version=${version}`).toBe(200);
  return (res.json as { text: string }).text;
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
    report = await findDocument(a, REPORT_MATCH);
    invoice = await findDocument(a, INVOICE_MATCH);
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
    const current = (await findDocument(a, invoice.name)).currentVersionNo;
    await a.goto(docUrl(invoice));
    await expect(a.getByTestId('current-version')).toHaveText(`v${current}`);
    await restoreV1(a, current + 1);
    // The whole text of each version (v1 and v2 differ on a later page: the corrected total).
    const docText = async (version: number) => {
      const res = await apiCall(a, 'GET', `/api/v1/documents/${invoice.id}/versions`);
      const pages = (res.json as { items: { versionNo: number; pageCount: number | null }[] }).items.find((v) => v.versionNo === version)?.pageCount ?? 1;
      const texts: string[] = [];
      for (let n = 1; n <= pages; n++) texts.push(await pageText(a, invoice.id, version, n));
      return texts.join('\f');
    };
    const [v1, restored, previous] = [await docText(1), await docText(current + 1), await docText(current)];
    expect(restored).toBe(v1);
    if (current === 2) expect(restored, 'v1 and v2 have different text').not.toBe(previous);
    console.log(`v${current + 1} text equals v1 (${v1.length} chars); differs from v${current}: ${restored !== previous}`);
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
    // Start from Comfortable (a previous, interrupted run may have left Compact).
    await gotoBrowse(a);
    expect((await apiCall(a, 'PATCH', '/api/v1/me/preferences', { density: null })).status, 'reset density').toBe(200);
    await a.evaluate(() => localStorage.removeItem('dms.preferences'));
    await a.reload();
    await expect(a.locator('html')).toHaveAttribute('data-density', 'comfortable');
    const before = await firstRowHeight(a, 'Contents of Acme Corp');
    await chooseCompact(a);
    await gotoBrowse(a);
    const after = await firstRowHeight(a, 'Contents of Acme Corp');
    expect(before - after).toBeGreaterThanOrEqual(7);

    await a.evaluate(() => localStorage.removeItem('dms.preferences'));
    await a.getByRole('button', { name: /, account menu$/ }).click();
    await a.getByRole('menuitem', { name: 'Sign out' }).click();
    // The BFF ends the Keycloak session too and lands on its login form; only then is the session really gone.
    await expect(a.locator('#username')).toBeVisible();
    await a.goto(acme + '/browse');
    await keycloakSignIn(a);
    await expect(a.locator('html')).toHaveAttribute('data-density', 'compact');
    await gotoBrowse(a);
    expect(await firstRowHeight(a, 'Contents of Acme Corp')).toBe(after);

    // Back to Comfortable for the next run.
    const res = await apiCall(a, 'PATCH', '/api/v1/me/preferences', { density: 'comfortable' });
    expect(res.status, 'PATCH /me/preferences').toBe(200);
  });
});
