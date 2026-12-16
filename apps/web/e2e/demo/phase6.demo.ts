import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, gotoBrowse, openRow, row } from '../support/phase1';
import {
  addNote,
  addStamp,
  annotationsTabJourney,
  bothView,
  bulkMoveTo,
  compareVersions,
  highlightWord,
  openInvoice,
  progressToast,
  redactBetween,
  rowNames,
} from '../support/phase6';

/**
 * Phase 6 demo script (MASTER_PLAN, Phase 6, steps 1–5) in a real browser against the running compose stack:
 * `pnpm demo:phase6`, then `pnpm demo:verify 6`.
 *
 * Seed (CORE stream, T6.90): "ACME INV-4471" (Finance / Invoices 2026) with v1 and v2, a text layer with "Total" and the
 * IBAN `FR76 3000 6000 0112 3456 7890 189` on page 3, alice holding annotate and redact on it, the four default stamps,
 * Finance / "To file" with at least 3 documents alice can move and Finance / "Archive 2026" as the target.
 * Users sign in through Keycloak (password "demo").
 *
 * Re-runnable: every annotation alice can edit on the invoice is deleted before and after the run (the probes only read
 * it), and the three moved documents are moved back to "To file" at the end (and before, when a failed run left them in
 * "Archive 2026").
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const DOC = 'ACME INV-4471';
const TO_FILE = 'To file';
const ARCHIVE = 'Archive 2026';

/** API call from inside the page (same origin, session and CSRF cookies); Node does not resolve `*.localhost`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function apiCall(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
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

async function keycloakSignIn(page: Page, username: string, password: string, displayName: RegExp) {
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await keycloakSignIn(page, username, 'demo', displayName);
  return { context, page };
}

/** Deletes every annotation of the current version that alice may delete (leftovers of an earlier run). */
async function clearAnnotations(page: Page, documentId: string) {
  const list = await apiCall(page, 'GET', `/api/v1/documents/${documentId}/annotations`);
  expect(list.status).toBe(200);
  for (const a of list.json.items as Array<{ id: string; canEdit: boolean }>) {
    if (a.canEdit) expect((await apiCall(page, 'DELETE', `/api/v1/documents/${documentId}/annotations/${a.id}`)).status).toBe(204);
  }
}

/** Moves every document of `from` named like the demo's into `to` (POST /operations, polled), when a failed run left them. */
async function moveAllBack(page: Page, from: string, to: string) {
  const root = (await apiCall(page, 'GET', '/api/v1/folders/root')).json;
  const kids = async (id: string) => (await apiCall(page, 'GET', `/api/v1/folders/${id}/children?limit=200`)).json.items as Array<{ id: string; kind: string; name: string }>;
  const finance = (await kids(root.id)).find((i) => i.name === 'Finance')!;
  const folders = await kids(finance.id);
  const src = folders.find((i) => i.name === from)!;
  const dst = folders.find((i) => i.name === to)!;
  const docs = (await kids(src.id)).filter((i) => i.kind === 'document').map((i) => i.id);
  if (docs.length === 0) return;
  const op = await apiCall(page, 'POST', '/api/v1/operations', { type: 'move', documentIds: docs, targetFolderId: dst.id });
  expect(op.status).toBe(202);
  await expect
    .poll(async () => (await apiCall(page, 'GET', `/api/v1/operations/${op.json.id}`)).json.status, { timeout: 60_000 })
    .toMatch(/^(done|partial|failed)$/);
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 6 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let rootName = 'Acme Corp';
  let documentId = '';

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
  });

  test.afterAll(async () => {
    try {
      if (documentId) await clearAnnotations(alice.page, documentId);
    } finally {
      await alice?.context.close();
    }
  });

  test('setup: the root folder name; leftovers of an earlier run are cleaned up', async () => {
    const root = await apiCall(alice.page, 'GET', '/api/v1/folders/root');
    expect(root.status).toBe(200);
    rootName = root.json.name;
    // Documents an interrupted run left in "Archive 2026" go back to "To file" (the seed made the archive empty).
    await moveAllBack(alice.page, ARCHIVE, TO_FILE);
  });

  test('step 1: open ACME INV-4471, Total → Highlight selection, a note "check VAT", the stamp APPROVED', async () => {
    const a = alice.page;
    await openInvoice(a, rootName, DOC);
    documentId = /\/documents\/([^/?]+)/.exec(a.url())![1]!;
    await clearAnnotations(a, documentId);
    await a.reload();
    await bothView(a, DOC);
    await expectNoAxeViolations(a, 'viewer with annotation tools');
    await highlightWord(a, DOC, 'Total');
    await addNote(a, DOC, 'check VAT');
    await addStamp(a, DOC, 'APPROVED');
    await expectNoAxeViolations(a, 'viewer with a highlight, a note and a stamp');
  });

  test('step 2: Annotations tab: focus each item with the keyboard, edit the note, delete the stamp, Show: notes off and on', async () => {
    await annotationsTabJourney(alice.page, 'check VAT', 'check VAT again');
  });

  test('step 3: Redact tool: a box over the IBAN → hatched pending mark; "Redactions are applied in a later release"', async () => {
    await redactBetween(alice.page, DOC, 3, 'FR76', '189');
  });

  test('step 4: Versions → Compare v1 and v2: side-by-side pages, synced scrolling, metadata of each version', async () => {
    await compareVersions(alice.page, DOC);
    await clearAnnotations(alice.page, documentId);
  });

  test('step 5: Finance / To file: select 3 documents → Move to… → Archive 2026: one progress toast, all 3 move, results', async () => {
    const a = alice.page;
    await gotoBrowse(a);
    await openRow(a, rootName, 'Finance');
    await openRow(a, 'Finance', TO_FILE);
    await expect(grid(a, TO_FILE)).toBeVisible();
    const names = (await rowNames(a, TO_FILE)).slice(0, 3);
    expect(names.length, 'documents in Finance / To file').toBe(3);
    await bulkMoveTo(a, TO_FILE, names, ['Finance', ARCHIVE]);
    await expect(progressToast(a, 3)).toBeVisible({ timeout: 30_000 });
    // All three move; if one failed the per-item dialog would list it with its reason.
    const done = a.getByRole('region', { name: 'Notifications' }).getByText(`Moved 3 documents to “${ARCHIVE}”`);
    const results = a.getByRole('dialog', { name: 'Move results' });
    await expect(done.or(results)).toBeVisible({ timeout: 60_000 });
    if (await results.isVisible()) await expectNoAxeViolations(a, 'bulk operation results');
    await expect(results).toBeHidden();
    for (const name of names) await expect(row(grid(a, TO_FILE), name)).toHaveCount(0);

    // Back again (leaves the seed as it was).
    await a.getByRole('treegrid', { name: 'Folder tree' }).getByRole('row', { name: ARCHIVE, exact: true }).first().click();
    for (const name of names) await expect(row(grid(a, ARCHIVE), name)).toBeVisible();
    await bulkMoveTo(a, ARCHIVE, names, ['Finance', TO_FILE]);
    await expect(a.getByRole('region', { name: 'Notifications' }).getByText(`Moved 3 documents to “${TO_FILE}”`)).toBeVisible({ timeout: 60_000 });
    for (const name of names) await expect(row(grid(a, ARCHIVE), name)).toHaveCount(0);
  });
});
