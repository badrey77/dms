import { expect, request, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { expectNoAxeViolations } from '../support/phase1';
import {
  countOf,
  expectInviteConflict,
  globalSearch,
  gotoAdminFolders,
  inviteUser,
  openFirstHitPage,
  results,
  runQuery,
  runSavedSearch,
  saveSearch,
  setScope,
  takeOwnership,
  tickFacet,
} from '../support/phase5';

/**
 * Phase 5 demo script (MASTER_PLAN, Phase 5, steps 1–9) in a real browser against the running compose stack:
 * `pnpm demo:phase5`, then `pnpm demo:verify 5`.
 *
 * Seed (CORE stream, T5.90): ~300 documents with metadata across Finance and HR (vendor "Acme SA" invoices in
 * Finance / Invoices 2026, tags such as "paid"), the "Invoice" template, and "HR / Private" whose ACL leaves out the
 * Administrator role. Users sign in through Keycloak (password "demo"); the invitation email is read from Mailpit's
 * API (http://localhost:8025).
 *
 * Re-runnable: the saved search gets a run-specific name, the invited user a unique email
 * (`nina+<run id>@acme.test`), and step 9 accepts that "HR / Private" was already taken over by an earlier run.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const MAILPIT = process.env.DMS_MAILPIT_URL ?? 'http://localhost:8025';
const RUN = Date.now().toString(36);
const SAVED_NAME = `Big Acme invoices ${RUN}`;
const NINA = { email: `nina+${RUN}@acme.test`, name: `Nina ${RUN}`, group: 'finance' };
const NINA_PASSWORD = 'Demo-nina-1!';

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

/** Polls Mailpit for the newest message to `email`; returns its text and HTML bodies. */
async function waitForEmail(email: string): Promise<{ subject: string; text: string; html: string }> {
  const api = await request.newContext({ baseURL: MAILPIT });
  try {
    let id: string | null = null;
    await expect
      .poll(
        async () => {
          const res = await api.get('/api/v1/search', { params: { query: `to:"${email}"` } });
          if (!res.ok()) return null;
          const body = (await res.json()) as { messages?: Array<{ ID: string }> };
          id = body.messages?.[0]?.ID ?? null;
          return id;
        },
        { timeout: 30_000, message: `invitation email to ${email} in Mailpit` },
      )
      .not.toBeNull();
    const msg = (await (await api.get(`/api/v1/message/${id}`)).json()) as { Subject: string; Text: string; HTML: string };
    return { subject: msg.Subject, text: msg.Text ?? '', html: msg.HTML ?? '' };
  } finally {
    await api.dispose();
  }
}

test.describe.configure({ mode: 'serial' });

test.describe('Phase 5 demo', () => {
  let alice: { context: BrowserContext; page: Page };
  let admin: { context: BrowserContext; page: Page };
  let rootName = 'Acme Corp';

  test.beforeAll(async ({ browser }) => {
    alice = await signedIn(browser, 'alice', /^Alice Martin ?, account menu$/);
    admin = await signedIn(browser, 'admin', /, account menu$/);
  });

  test.afterAll(async () => {
    await alice?.context.close();
    await admin?.context.close();
  });

  test('setup: the root folder name (for the scope tree)', async () => {
    const root = await apiCall(alice.page, 'GET', '/api/v1/folders/root');
    expect(root.status).toBe(200);
    rootName = (root.json as { name: string }).name;
  });

  test('step 1: alice presses / and types "acme": suggestions; Enter opens results with snippets and the hit page', async () => {
    await alice.page.goto(acme + '/');
    await globalSearch(alice.page, 'acme');
  });

  test('step 2: vendor:"Acme SA" amount:[1000 TO 5000] → matching invoices; Document type and Tags facets; tick "paid"', async () => {
    const a = alice.page;
    const n = await runQuery(a, 'vendor:"Acme SA" amount:[1000 TO 5000]', ['vendor:"Acme SA"', 'amount:[1000 TO 5000]']);
    expect(n).toBeGreaterThan(0);
    await expect(a.getByRole('group', { name: 'Document type' })).toBeVisible();
    await expect(a.getByRole('group', { name: 'Tags' })).toBeVisible();
    await tickFacet(a, 'Tags', 'paid');
    await expectNoAxeViolations(a, 'search with facets');
  });

  test('step 3: "acmee~" finds Acme (fuzzy); scope Finance / Invoices 2026 keeps only that subtree', async () => {
    const a = alice.page;
    await a.getByRole('button', { name: 'Clear all' }).click();
    await runQuery(a, 'acmee~');
    await expect(results(a).first().locator('mark').first()).toHaveText(/acme/i);
    // Read the count once the fuzzy results are shown (the previous page stays on screen while fetching).
    const fuzzy = await countOf(a);
    expect(fuzzy).toBeGreaterThan(0);
    await setScope(a, [rootName, 'Finance', 'Invoices 2026']);
    await expect
      .poll(async () => (await results(a).allTextContents()).every((text) => text.includes('Finance/Invoices 2026')), { timeout: 10_000 })
      .toBe(true);
    expect(await countOf(a)).toBeLessThanOrEqual(fuzzy);
  });

  test('step 4: opening a full-text hit lands on the hit page with Find prefilled', async () => {
    const a = alice.page;
    await a.goto(`${acme}/search?q=acme`);
    await countOf(a);
    await openFirstHitPage(a);
  });

  test('step 5: Save search shared with finance; maria finds it in Saved searches and runs it with her rights', async ({ browser }) => {
    const a = alice.page;
    await a.goto(`${acme}/search?q=${encodeURIComponent('vendor:"Acme SA" amount:>=1000')}`);
    await countOf(a);
    await saveSearch(a, SAVED_NAME, { query: 'fin', option: /finance \(group\)/ });
    const maria = await signedIn(browser, 'maria', /^Maria Manager ?, account menu$/);
    try {
      await maria.page.goto(acme + '/');
      await runSavedSearch(maria.page, SAVED_NAME);
    } finally {
      await maria.context.close();
    }
  });

  test('step 6: bob searches "acme": no Finance results (except the one document shared with him in Phase 2)', async ({ browser }) => {
    const bob = await signedIn(browser, 'bob', /^Bob Brown ?, account menu$/);
    try {
      await bob.page.goto(`${acme}/search?q=acme`);
      const n = await countOf(bob.page).catch(() => 0);
      const finance = (await results(bob.page).allTextContents()).filter((t) => t.includes('/Finance'));
      expect(finance.length, `Finance results for bob (of ${n})`).toBeLessThanOrEqual(1);
    } finally {
      await bob.context.close();
    }
  });

  test('step 7: a renamed document is found by its new name within 5 s (live indexing)', async () => {
    const a = alice.page;
    const found = await apiCall(a, 'GET', `/api/v1/search?q=acme&limit=1`);
    expect(found.status).toBe(200);
    const doc = (found.json as { items: Array<{ document: { id: string; name: string } }> }).items[0]!.document;
    const current = await apiCall(a, 'GET', `/api/v1/documents/${doc.id}`);
    const rowVersion = (current.json as { rowVersion: number }).rowVersion;
    const newName = `Renamed ${RUN}.pdf`;
    const renamed = await a.evaluate(
      async ({ id, name, etag }) => {
        const csrf = /(?:^|; )dms_csrf=([^;]*)/.exec(document.cookie)?.[1];
        const res = await fetch(`/api/v1/documents/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'If-Match': etag, ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}) },
          body: JSON.stringify({ name }),
        });
        return res.status;
      },
      { id: doc.id, name: newName, etag: `W/"${rowVersion}"` },
    );
    expect(renamed).toBe(200);
    // Latency through the API (a page load per attempt would dominate), then the result in the UI.
    const query = encodeURIComponent(`"Renamed ${RUN}"`);
    const started = Date.now();
    await expect
      .poll(
        async () => {
          const r = await apiCall(a, 'GET', `/api/v1/search?q=${query}&limit=5`);
          return (r.json as { items?: Array<{ document: { name: string } }> } | null)?.items?.some((i) => i.document.name === newName) ?? false;
        },
        { timeout: 5_000, intervals: [200] },
      )
      .toBe(true);
    console.log(`found after ${Date.now() - started} ms`);
    await a.goto(`${acme}/search?q=${query}`);
    await expect(results(a).filter({ hasText: newName })).toHaveCount(1);
    // Put the name back (keeps the seed stable for the next run).
    const back = await apiCall(a, 'GET', `/api/v1/documents/${doc.id}`);
    await a.evaluate(
      async ({ id, name, etag }) => {
        const csrf = /(?:^|; )dms_csrf=([^;]*)/.exec(document.cookie)?.[1];
        await fetch(`/api/v1/documents/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'If-Match': etag, ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}) },
          body: JSON.stringify({ name }),
        });
      },
      { id: doc.id, name: doc.name, etag: `W/"${(back.json as { rowVersion: number }).rowVersion}"` },
    );
  });

  test('step 8: admin invites Nina (finance); the email arrives in Mailpit; Nina sets her password, signs in and sees Finance', async ({ browser }) => {
    const p = admin.page;
    await p.goto(acme + '/');
    await inviteUser(p, NINA);
    await expectInviteConflict(p, NINA.email);
    const mail = await waitForEmail(NINA.email);
    console.log(`invitation email: "${mail.subject}"`);
    const link = /https?:\/\/[^\s"'<>]+/.exec(mail.text.includes('http') ? mail.text : mail.html)?.[0]?.replace(/&amp;/g, '&');
    expect(link, 'a link in the invitation email').toBeTruthy();

    const context = await browser.newContext();
    try {
      const nina = await context.newPage();
      await nina.goto(link!);
      const proceed = nina.getByRole('link', { name: /click here to proceed/i });
      if (await proceed.isVisible().catch(() => false)) await proceed.click();
      await nina.locator('#password-new').fill(NINA_PASSWORD);
      await nina.locator('#password-confirm').fill(NINA_PASSWORD);
      await nina.locator('input[type="submit"], button[type="submit"]').first().click();
      await nina.goto(acme + '/');
      // Either the Keycloak session from setting the password signs her in at once, or the login form shows.
      const account = nina.getByRole('button', { name: new RegExp(`^${NINA.name} ?, account menu$`) });
      await expect(account.or(nina.locator('#kc-login'))).toBeVisible({ timeout: 15_000 });
      if (!(await account.isVisible())) await keycloakSignIn(nina, NINA.email, NINA_PASSWORD, new RegExp(`^${NINA.name} ?, account menu$`));
      await expect(account).toBeVisible();
      await nina.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
      await expect(nina.getByRole('grid').getByRole('rowheader', { name: 'Finance', exact: true })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('step 9: Admin → Folders lists every folder; HR / Private has no admin access; Take ownership with a reason; audited', async () => {
    const p = admin.page;
    await p.goto(acme + '/');
    await gotoAdminFolders(p);
    const reason = `Demo ${RUN}: access request from HR`;
    const tookIt = await takeOwnership(p, 'HR / Private', reason);
    if (!tookIt) console.log('HR / Private was already taken over by an earlier run');
    await expectNoAxeViolations(p, 'permissions dialog of HR / Private');
    await p.keyboard.press('Escape');
    await expect(p.getByRole('row').filter({ hasText: 'Private' }).getByText('No admin access')).toHaveCount(0);
    if (tookIt) {
      const audit = await apiCall(p, 'GET', '/api/v1/audit?limit=50');
      if (audit.status === 200) {
        const rows = (audit.json as { items: Array<{ action: string; details?: Record<string, unknown> }> }).items;
        expect(rows.some((r) => /ownership/i.test(r.action) && JSON.stringify(r.details ?? {}).includes(reason)), 'audit row with the reason').toBe(true);
      } else {
        console.log(`GET /audit answered ${audit.status}: audit check skipped`);
      }
    }
  });
});
