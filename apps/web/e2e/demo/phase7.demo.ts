import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { addOidcProvider, deleteProviderIfPresent, openAdminPage, uploadRefusedByQuota } from '../support/phase7';

/**
 * Phase 7 demo script (docs/demo/phase-7.md, steps 1, 2, 4, 6 and 8) in a real browser against the running compose stack:
 * `pnpm demo:phase7`, then `pnpm demo:verify 7`. Nothing is mocked: Keycloak realms `platform`, `t-initech` and
 * `ext-initech`, the BFF, the API, the quota checks.
 *
 * Step 3 (the invitation e-mail, set a password) is covered by the API integration test and by hand; here the Keycloak
 * Admin API sets ian's password (admin / admin on :8180) so the script can sign in, and ian enrols TOTP in the browser
 * (the required action of a platform-created admin) with a code computed from the displayed secret. Steps 5 (invite lou),
 * 7 (`pnpm demo:meter-usage`) and 9 (support access) are covered by the probes or by hand.
 *
 * Re-runnable: an existing `initech` tenant is reused (created otherwise), ian's password and TOTP are reset, the demo
 * identity provider is deleted first and re-added, the storage override is removed and the tenant reactivated at the end.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const KC = process.env.KEYCLOAK_URL ?? 'http://localhost:8180';
const console_ = `http://platform.localhost:${PORT}`;
const initech = `http://initech.localhost:${PORT}`;
const acme = `http://acme.localhost:${PORT}`;
const IAN = 'ian@initech.test';
const IDP_NAME = 'Initech SSO';
const BIG_PDF = fileURLToPath(new URL('../../../../tools/demo/fixtures/big-25mb.pdf', import.meta.url));

/* ------------------------------------------------------------------ helpers */

async function keycloakSignIn(page: Page, username: string, password: string) {
  await page.locator('#username').fill(username);
  await page.locator('#password').fill(password);
  await page.locator('#kc-login').click();
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret: string, step = Math.floor(Date.now() / 30_000)): string {
  let bits = '';
  for (const c of secret.replace(/[\s=]/g, '').toUpperCase()) bits += BASE32.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1]! & 0xf;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}

let ianSecret: string | null = null;
let lastStep = 0;
/** A code Keycloak has not seen yet: wait for the next 30 s step when the last one was used in this one. */
async function freshTotp(page: Page): Promise<string> {
  if (!ianSecret) throw new Error('ian has not enrolled TOTP yet');
  while (Math.floor(Date.now() / 30_000) <= lastStep) await page.waitForTimeout(1000);
  lastStep = Math.floor(Date.now() / 30_000);
  return totp(ianSecret);
}

/** ian signs in through the tenant realm; the first time Keycloak asks him to configure an authenticator. */
async function signInIan(page: Page) {
  await keycloakSignIn(page, IAN, 'demo');
  const setup = page.locator('#kc-totp-secret-key, a#mode-manual, #mode-manual');
  const code = page.locator('#otp');
  await expect(setup.first().or(code).or(page.getByTestId('tenant-name'))).toBeVisible({ timeout: 30_000 });
  if (await code.isVisible().catch(() => false)) {
    await code.fill(await freshTotp(page));
    await page.locator('#kc-login').click();
  } else if (await setup.first().isVisible().catch(() => false)) {
    const manual = page.locator('#mode-manual');
    if (await manual.isVisible().catch(() => false)) await manual.click();
    ianSecret = ((await page.locator('#kc-totp-secret-key').textContent()) ?? '').replace(/\s/g, '');
    await page.locator('#totp').fill(await freshTotp(page));
    const label = page.locator('#userLabel');
    if (await label.isVisible().catch(() => false)) await label.fill('demo');
    await page.locator('#saveTOTPBtn').click();
  }
  await expect(page.getByTestId('tenant-name')).toHaveText('Initech', { timeout: 30_000 });
}

/** Keycloak Admin API (Node can reach localhost:8180), realm `t-initech` unless the path names another realm. */
async function keycloakAdmin() {
  const form = new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' });
  const tokenRes = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, { method: 'POST', body: form });
  const token = ((await tokenRes.json()) as { access_token: string }).access_token;
  return async (method: string, path: string, body?: unknown, realm = 't-initech') => {
    const res = await fetch(`${KC}/admin/realms/${realm}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
}

/**
 * Re-runs: deleting the provider also deleted ines's broker link, so her next login would hit Keycloak's "account
 * already exists" flow. Link her existing t-initech account to the re-added provider (a fresh stack has no ines yet).
 */
async function relinkInes() {
  const kc = await keycloakAdmin();
  const [local] = (await kc('GET', '/users?username=ines&exact=true')) as Array<{ id: string }>;
  if (!local) return;
  const idps = (await kc('GET', '/identity-provider/instances')) as Array<{ alias: string; displayName?: string }>;
  const idp = idps.find((i) => i.displayName === IDP_NAME);
  const [remote] = (await kc('GET', '/users?username=ines&exact=true', undefined, 'ext-initech')) as Array<{ id: string }>;
  if (!idp || !remote) return;
  const links = (await kc('GET', `/users/${local.id}/federated-identity`)) as Array<{ identityProvider: string }>;
  if (links.some((l) => l.identityProvider === idp.alias)) return;
  await kc('POST', `/users/${local.id}/federated-identity/${idp.alias}`, { identityProvider: idp.alias, userId: remote.id, userName: 'ines' });
}

/** ian has the password "demo" and must enrol TOTP again. */
async function resetIan() {
  const kc = await keycloakAdmin();
  const users = (await kc('GET', `/users?email=${encodeURIComponent(IAN)}&exact=true`)) as Array<{ id: string }>;
  if (!users[0]) throw new Error(`user ${IAN} not found in realm t-initech`);
  const id = users[0].id;
  const creds = (await kc('GET', `/users/${id}/credentials`)) as Array<{ id: string; type: string }>;
  for (const c of creds.filter((c) => c.type === 'otp')) await kc('DELETE', `/users/${id}/credentials/${c.id}`);
  await kc('PUT', `/users/${id}/reset-password`, { type: 'password', value: 'demo', temporary: false });
  await kc('PUT', `/users/${id}`, { enabled: true, emailVerified: true, requiredActions: ['CONFIGURE_TOTP'] });
}

async function operatorSignIn(page: Page) {
  await page.goto(console_ + '/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/realms\/platform\//);
  await keycloakSignIn(page, 'operator', 'demo');
  await expect(page.getByRole('heading', { level: 1, name: 'Tenants' })).toBeVisible();
}

async function newPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  return { context, page: await context.newPage() };
}

/* ------------------------------------------------------------------ script */

test.describe.configure({ mode: 'serial' });

test.describe('Phase 7 demo', () => {
  test.setTimeout(300_000);
  let operator: Page;
  let ian: Page;

  test('steps 1 and 2: operator signs in, tenant list, creates Initech (Provisioning, then Active)', async ({ browser }) => {
    ({ page: operator } = await newPage(browser));
    await operatorSignIn(operator);
    const grid = operator.getByRole('grid', { name: 'Tenants' });
    await expect(grid.getByRole('row', { name: /Acme Corp/ })).toContainText('Active');
    await expect(grid.getByRole('row', { name: /Globex Inc/ })).toContainText('Active');

    if ((await grid.getByRole('row', { name: /Initech/ }).count()) === 0) {
      await operator.getByRole('button', { name: 'New tenant' }).click();
      const dialog = operator.getByRole('dialog', { name: 'New tenant' });
      await dialog.getByRole('textbox', { name: /^Name/ }).fill('Initech');
      await expect(dialog.getByRole('textbox', { name: /^Slug/ })).toHaveValue('initech');
      await dialog.getByRole('textbox', { name: /^First administrator e-mail/ }).fill(IAN);
      await dialog.getByRole('button', { name: 'Create tenant' }).click();
      const progress = operator.getByRole('dialog', { name: 'Creating the workspace' });
      await expect(progress.getByText('Active', { exact: true })).toBeVisible({ timeout: 90_000 });
      await progress.getByRole('button', { name: 'Close' }).click();
    } else if (/Suspended/i.test((await grid.getByRole('row', { name: /Initech/ }).textContent()) ?? '')) {
      // A previous run stopped between suspend and reactivate.
      await operator.getByRole('link', { name: 'Initech' }).click();
      await operator.getByRole('button', { name: 'Reactivate' }).click();
      await operator.getByRole('alertdialog').getByRole('button', { name: 'Reactivate' }).click();
      await expect(operator.getByRole('button', { name: 'Suspend' })).toBeVisible();
      await operator.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Tenants' }).click();
    }
    await expect(grid.getByRole('row', { name: /Initech/ })).toContainText('Active');
  });

  test('step 3 (scripted): ian gets a password and enrols TOTP, then lands on the empty Initech workspace', async ({ browser }) => {
    await resetIan();
    ({ page: ian } = await newPage(browser));
    await ian.goto(initech + '/');
    await expect(ian).toHaveURL(/\/realms\/t-initech\//);
    await signInIan(ian);
    await expect(ian).toHaveURL(new RegExp(`^${initech}/`));
  });

  test('step 4: ian adds the Initech corporate IdP, tests and saves it; ines signs in through it', async ({ browser }) => {
    await openAdminPage(ian, 'Identity providers');
    await deleteProviderIfPresent(ian, IDP_NAME);
    await addOidcProvider(ian, {
      displayName: IDP_NAME,
      issuer: process.env.DMS_INITECH_ISSUER ?? 'http://auth.localhost:8180/realms/ext-initech',
      clientId: 't-initech-broker',
      clientSecret: 'initech-broker-secret',
    });
    await relinkInes();

    // A fresh browser: the Initech login now offers the provider; ines signs in through it.
    const { context, page } = await newPage(browser);
    await page.goto(initech + '/');
    await expect(page).toHaveURL(/\/realms\/t-initech\//);
    await page.getByRole('link', { name: new RegExp(IDP_NAME) }).click();
    await expect(page).toHaveURL(/\/realms\/ext-initech\//);
    await keycloakSignIn(page, 'ines', 'demo');
    // First broker login may ask to review the profile.
    const review = page.locator('#kc-idp-review-profile-form, #kc-update-profile-form, #kc-register-form');
    await expect(review.or(page.getByTestId('tenant-name'))).toBeVisible({ timeout: 30_000 });
    if (await review.isVisible().catch(() => false)) await page.locator('input[type=submit], button[type=submit]').first().click();
    await expect(page.getByTestId('tenant-name')).toHaveText('Initech', { timeout: 30_000 });
    await context.close();

    // ian sees ines under Admin → Users.
    await openAdminPage(ian, 'Users');
    await expect(ian.getByRole('grid').getByText(/ines/i).first()).toBeVisible();
  });

  test('step 6: operator caps Initech at 20 MB; the 25 MB upload is refused and Usage shows the quota', async () => {
    await operator.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Tenants' }).click();
    await operator.getByRole('link', { name: 'Initech' }).click();
    await operator.getByRole('textbox', { name: /^Storage \(MB\)/ }).fill('20');
    await operator.getByRole('button', { name: 'Save quota' }).click();
    await expect(operator.getByText('Quota of Initech saved')).toBeVisible();

    await ian.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
    await uploadRefusedByQuota(ian, 'Initech', BIG_PDF, /Storage quota exceeded \(20 MB\)/);
    await ian.keyboard.press('Escape');
    await openAdminPage(ian, 'Usage');
    await expect(ian.getByRole('progressbar', { name: 'Storage' })).toContainText('of 20 MB');
  });

  test('step 8: suspending Initech shows "This workspace is suspended" to ian, Acme is unaffected; reactivate', async ({ browser }) => {
    await operator.getByRole('button', { name: 'Suspend' }).click();
    const dialog = operator.getByRole('dialog', { name: 'Suspend Initech' });
    await dialog.getByRole('textbox', { name: /^Reason/ }).fill('demo suspension');
    await dialog.getByRole('button', { name: 'Suspend workspace' }).click();
    await expect(operator.getByText(/demo suspension/)).toBeVisible();

    // ian's next request (a reload here: within 30 s of step 6 a click on Browse is answered from the query cache, no
    // request). The sessions are revoked, so he may have to sign in again before the message shows.
    await ian.reload();
    const message = ian.getByRole('heading', { level: 1, name: 'Workspace suspended' });
    await expect(message.or(ian.locator('#username'))).toBeVisible({ timeout: 30_000 });
    if (await ian.locator('#username').isVisible().catch(() => false)) {
      await keycloakSignIn(ian, IAN, 'demo');
      const code = ian.locator('#otp');
      await expect(message.or(code)).toBeVisible({ timeout: 30_000 });
      if (await code.isVisible().catch(() => false)) {
        await code.fill(await freshTotp(ian));
        await ian.locator('#kc-login').click();
      }
    }
    await expect(message).toBeVisible({ timeout: 30_000 });
    await expect(ian.getByText(/This workspace is suspended/)).toBeVisible();

    // Acme users are unaffected.
    const { context, page } = await newPage(browser);
    await page.goto(acme + '/');
    await expect(page).toHaveURL(/\/realms\/t-acme\//);
    await keycloakSignIn(page, 'alice', 'demo');
    await expect(page.getByTestId('tenant-name')).toHaveText('Acme Corp');
    await context.close();

    // Reactivate (and drop the 20 MB override so the demo can be run again).
    await operator.getByRole('button', { name: 'Reactivate' }).click();
    await operator.getByRole('alertdialog').getByRole('button', { name: 'Reactivate' }).click();
    await expect(operator.getByRole('button', { name: 'Suspend' })).toBeVisible();
    await operator.getByRole('textbox', { name: /^Storage \(MB\)/ }).fill('');
    await operator.getByRole('button', { name: 'Save quota' }).click();
    await expect(operator.getByText('Quota of Initech saved')).toBeVisible();
  });
});
