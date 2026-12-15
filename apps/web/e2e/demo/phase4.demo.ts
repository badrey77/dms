import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { expectNoAxeViolations } from '../support/phase1';
import {
  addTag,
  chooseTemplate,
  createInvoiceTemplate,
  editAmount,
  expectHistory,
  fillInvoice,
  linkDocument,
  openMetadataTab,
  removeLinkIfPresent,
  removeTagIfPresent,
  saveIntoConflict,
} from '../support/phase4';

/**
 * Phase 4 demo script (MASTER_PLAN, Phase 4, steps 1–5) in a real browser against the running compose stack:
 * `pnpm demo:phase4`, then `pnpm demo:verify 4`.
 *
 * Seed (CORE stream, T4.90): the Phase 3 seed (ACME INV-4471 in Finance / Invoices 2026, scan-receipt.png in HR /
 * Contracts) plus some existing tags; no "Invoice" template (step 1 creates it). admin and alice sign in through
 * Keycloak (password "demo").
 *
 * Re-runnable: when a template named "Invoice" already exists, step 1 creates "Invoice <run id>" instead (keys are
 * unique per tenant and templates cannot be deleted, D-21), and alice switches the document to it through the
 * field-mapping dialog. Tags q4 / paid and the scan-receipt link are removed first when a previous run left them.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const INVOICE_MATCH = process.env.DMS_DEMO_INVOICE_DOC ?? /INV-4471/;
const RECEIPT = process.env.DMS_DEMO_RECEIPT_DOC ?? 'scan-receipt.png';

interface Child {
  id: string;
  kind: 'folder' | 'document';
  name: string;
}

/** API call from inside the page (same origin, session and CSRF cookies); Node does not resolve `*.localhost`. */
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

/** Breadth-first walk of the folders the user can see until a document matches. */
async function findDocument(page: Page, match: string | RegExp): Promise<{ id: string; name: string }> {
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
        else if (matches(c.name, match)) return { id: c.id, name: c.name };
      }
      cursor = children.nextCursor ?? null;
    } while (cursor);
  }
  throw new Error(`No document matching ${String(match)} is visible`);
}

async function keycloakSignIn(page: Page, username: string, displayName: RegExp) {
  await expect(page).toHaveURL(/\/realms\/t-acme\//);
  await page.locator('#username').fill(username);
  await page.locator('#password').fill('demo');
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new RegExp(`^${acme}/`));
  await expect(page.getByRole('button', { name: displayName })).toBeVisible();
}

async function signedIn(browser: Browser, username: string, displayName: RegExp): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(acme + '/');
  await keycloakSignIn(page, username, displayName);
  return { context, page };
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 4 demo', () => {
  let admin: { context: BrowserContext; page: Page };
  let alice: { context: BrowserContext; page: Page };
  let templateName = 'Invoice';
  let invoice: { id: string; name: string };
  const docUrl = () => `${acme}/documents/${invoice.id}`;

  test.beforeAll(async ({ browser }) => {
    admin = await signedIn(browser, 'admin', /, account menu$/);
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
  });

  test.afterAll(async () => {
    await admin?.context.close();
    await alice?.context.close();
  });

  test('setup: find ACME INV-4471 and scan-receipt.png; pick a free template name', async () => {
    invoice = await findDocument(alice.page, INVOICE_MATCH);
    await findDocument(alice.page, RECEIPT);
    const list = await apiCall(admin.page, 'GET', '/api/v1/templates?includeRetired=true');
    expect(list.status, 'GET /templates').toBe(200);
    const names = (list.json as { items: Array<{ name: string }> }).items.map((t) => t.name);
    if (names.includes('Invoice')) templateName = `Invoice ${Date.now().toString(36)}`;
    console.log(`template: "${templateName}" (existing: ${names.join(', ') || 'none'})`);
  });

  test('step 1: admin → Templates → New "Invoice": 4 fields, Amount moved above Date with Alt+↑, saved; Preview shows the form', async () => {
    await admin.page.goto(acme + '/');
    await createInvoiceTemplate(admin.page, templateName);
  });

  test('step 2: alice → Metadata → Template: Invoice → Edit; "4471" fails the regex inline; INV-4471, date, amount → Save', async () => {
    const a = alice.page;
    await a.goto(docUrl());
    await openMetadataTab(a);
    await expectNoAxeViolations(a, 'metadata tab');
    await chooseTemplate(a, templateName);
    await fillInvoice(a, '1240.00');
  });

  test('step 3: a second tab saves another amount; saving in the first tab opens the conflict dialog (reload / compare)', async () => {
    const first = alice.page;
    await first.goto(docUrl());
    await openMetadataTab(first);
    await editAmount(first, '1500');

    const second = await alice.context.newPage();
    await second.goto(docUrl());
    await openMetadataTab(second);
    await editAmount(second, '1300');
    await second.getByRole('tabpanel', { name: 'Metadata' }).getByRole('button', { name: 'Save' }).click();
    await expect(second.getByRole('tabpanel', { name: 'Metadata' }).getByRole('button', { name: 'Edit' })).toBeVisible();
    await second.close();

    await saveIntoConflict(first, /1,300\.00/, /1,500\.00/);
  });

  test('step 4: tags q4 and paid (autocomplete), link scan-receipt.png as Related', async () => {
    const a = alice.page;
    await a.goto(docUrl());
    await openMetadataTab(a);
    await removeTagIfPresent(a, 'q4');
    await removeTagIfPresent(a, 'paid');
    await removeLinkIfPresent(a, RECEIPT);
    await addTag(a, 'q4');
    await addTag(a, 'paid');
    await linkDocument(a, RECEIPT.replace(/\.[^.]+$/, ''), RECEIPT);
    await expectNoAxeViolations(a, 'metadata tab with tags and links');
  });

  test('step 5: Metadata → History: each change with before → after and who made it', async () => {
    const a = alice.page;
    await a.goto(docUrl());
    await openMetadataTab(a);
    await expectHistory(a, 'Alice Martin', [
      { action: 'Template changed' },
      { action: 'Fields changed', change: /INV-4471/ },
      { action: 'Tags changed', change: /paid/ },
      { action: 'Link added', change: new RegExp(RECEIPT.replace('.', '\\.')) },
    ]);
  });
});
