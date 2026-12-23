import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { expectNoAxeViolations } from '../support/phase1';

/**
 * Arabic / right-to-left interface (docs/demo/arabic-rtl.md) in a real browser against the running compose stack
 * (`pnpm demo:phase13`). Keycloak login page in Arabic (language links, dir="rtl", DMS strings, font), English and French
 * unchanged; Preferences → العربية saved through PATCH /me/preferences; then home, browse, viewer, upload (the Arabic letter,
 * OCR Auto), search with an Arabic query, tasks (Phase 13 SLA wording), review workbench, admin pages and the bell, each in
 * Arabic with a screenshot in `.tmp/arabic-*.png`. Language is set back to "Same as the browser" at the end.
 * Run: `DMS_DEMO_PHASE= pnpm --filter @dms/web exec playwright test -c playwright.demo.config.ts arabic.demo.ts --reporter=line`.
 */
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const acme = `http://acme.localhost:${PORT}`;
const shots = fileURLToPath(new URL('../../../../.tmp/', import.meta.url));
const ARABIC_LETTER = fileURLToPath(new URL('../../../../tools/demo/fixtures/scan-arabic-letter.tif', import.meta.url));
const shot = (page: Page, name: string) => page.screenshot({ path: `${shots}arabic-${name}.png` });

const mainNav = (page: Page) => page.getByRole('navigation', { name: 'الرئيسية' });

async function arabicFontReady(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await document.fonts.load('16px "IBM Plex Sans Arabic"', 'عربي');
    return document.fonts.check('16px "IBM Plex Sans Arabic"', 'عربي');
  });
}

test.describe.configure({ mode: 'serial' });

test.describe('Arabic interface on the real stack', () => {
  let context: BrowserContext;
  let page: Page;

  test.afterAll(async () => {
    // Back to "Same as the browser" so the other demo scripts see English.
    if (page) {
      await page.goto(acme + '/settings');
      await page.locator('label').filter({ hasText: /^(مثل المتصفح|Same as the browser)$/ }).click({ timeout: 10_000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
    }
    await context?.close();
  });

  test('Keycloak login page: English, French, Arabic (rtl, font, DMS strings), sign in', async ({ browser }) => {
    test.setTimeout(120_000);
    context = await browser.newContext({ locale: 'en-US' });
    page = await context.newPage();
    await page.goto(acme + '/');
    await expect(page).toHaveURL(/\/realms\/t-acme\//);
    const locales = page.locator('#kc-locale');
    // Each language in its own name (template.ftl), in Keycloak's order.
    await expect(locales.getByRole('link')).toHaveText(['العربية', 'English', 'Français']);
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('#kc-page-title')).toContainText('Sign in');
    await shot(page, 'kc-en');

    await locales.getByRole('link', { name: 'Français' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await shot(page, 'kc-fr');

    await locales.getByRole('link', { name: 'العربية' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(locales).toHaveAttribute('aria-label', 'اللغة'); // messages_ar.properties (DMS theme)
    await expect(page).toHaveTitle(/^تسجيل الدخول إلى .*Acme/); // loginTitle=تسجيل الدخول إلى {0} (DMS theme)
    await expect(page.locator('#kc-page-title')).toContainText(/[\u0600-\u06FF]/); // Keycloak's bundle
    // Keycloak's own Arabic bundle: the field labels and the button are Arabic.
    await expect(page.locator('label[for="username"]')).toContainText(/[\u0600-\u06FF]/);
    await expect(page.locator('#kc-login')).toHaveValue(/[\u0600-\u06FF]/);
    expect(await arabicFontReady(page), 'IBM Plex Sans Arabic on the login page').toBe(true);
    // The card is laid out right to left: the username label is right-aligned inside its field box.
    const label = (await page.locator('label[for="username"]').boundingBox())!;
    const field = (await page.locator('#username').boundingBox())!;
    expect(label.x + label.width).toBeGreaterThan(field.x + field.width - 40);
    await shot(page, 'kc-ar');

    await page.locator('#username').fill('alice');
    await page.locator('#password').fill('demo');
    await page.locator('#kc-login').click();
    await expect(page).toHaveURL(new RegExp(`^${acme}/`));
    await expect(page.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
  });

  test('Preferences → العربية: saved through PATCH /me/preferences, the page flips', async () => {
    await page.goto(acme + '/settings');
    const saved = page.waitForResponse((r) => r.url().includes('/api/v1/me/preferences') && r.request().method() === 'PATCH');
    await page.locator('label').filter({ hasText: /^العربية$/ }).click(); // React Aria: the input is visually hidden
    const res = await saved;
    expect(res.status()).toBe(200);
    expect(((await res.json()) as { language: string }).language).toBe('ar');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    // Follows the user: a reload reads it back from the server.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { level: 1, name: 'التفضيلات' })).toBeVisible();
    expect(await arabicFontReady(page), 'IBM Plex Sans Arabic in the app').toBe(true);
    await shot(page, 'preferences');
  });

  test('home and browse', async () => {
    await page.goto(acme + '/');
    await expect(page.getByRole('heading', { level: 1, name: /Alice Martin/ })).toBeVisible();
    const nav = (await mainNav(page).boundingBox())!;
    const main = (await page.getByRole('main').boundingBox())!;
    expect(nav.x, 'side navigation on the right').toBeGreaterThan(main.x);
    await shot(page, 'home');
    await expectNoAxeViolations(page, 'home (ar)');

    await mainNav(page).getByRole('link', { name: 'تصفح' }).click();
    const grid = page.getByRole('grid', { name: 'محتويات Acme Corp' });
    await expect(grid).toBeVisible();
    await grid.getByRole('rowheader', { name: 'Finance', exact: true }).dblclick();
    await expect(page.getByRole('grid', { name: 'محتويات Finance' })).toBeVisible();
    await shot(page, 'browse');
    await expectNoAxeViolations(page, 'browse (ar)');
  });

  test('upload drawer: the Arabic letter with OCR language Auto', async () => {
    test.setTimeout(420_000);
    await page.getByRole('button', { name: 'رفع', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'الرفع إلى Finance' });
    await expect(dialog).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'اختيار الملفات…' }).click();
    await (await chooser).setFiles(ARABIC_LETTER);
    await shot(page, 'upload');
    await expectNoAxeViolations(page, 'upload drawer (ar)');
    await dialog.getByRole('button', { name: /^رفع ملف/ }).click();
    await expect(dialog.getByText(/^اكتمل: تمت إضافة 1، وفشل 0\.$/)).toBeVisible({ timeout: 300_000 });
    await shot(page, 'upload-done');
    await dialog.getByRole('button', { name: /إغلاق/ }).first().click();
  });

  test('search with an Arabic query', async () => {
    test.setTimeout(180_000);
    const hit = page.getByTestId('search-result').filter({ hasText: 'scan-arabic-letter' }).first();
    for (let i = 0; i < 30; i++) {
      await page.goto(`${acme}/search?q=${encodeURIComponent('اسعار')}`);
      if (await hit.isVisible({ timeout: 4000 }).catch(() => false)) break;
    }
    await expect(hit).toBeVisible();
    await expect(hit.locator('mark').first()).toBeVisible();
    await shot(page, 'search');
    await expectNoAxeViolations(page, 'search (ar)');
  });

  test('viewer: page not mirrored, the page scroller is a left-to-right island', async () => {
    const hit = page.getByTestId('search-result').filter({ hasText: 'scan-arabic-letter' }).first();
    await hit.getByRole('link').first().click();
    await expect(page.getByRole('heading', { level: 1, name: /scan-arabic-letter/ })).toBeVisible();
    await expect(page.getByTestId('page-scroller')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('[data-page="1"]')).toBeVisible({ timeout: 60_000 });
    const t = await page.locator('[data-page="1"]').evaluate((el) => getComputedStyle(el).transform);
    expect(t === 'none' || !t.startsWith('matrix(-1'), 'page image not flipped').toBe(true);
    await page.waitForTimeout(4000); // page tiles
    await shot(page, 'viewer');
    await expectNoAxeViolations(page, 'viewer (ar)');
  });

  test('tasks inbox, task detail (SLA wording), bell, review workbench, admin pages', async () => {
    test.setTimeout(180_000);
    await page.goto(acme + '/tasks');
    await expect(page.getByRole('heading', { level: 1, name: 'المهام' })).toBeVisible();
    await shot(page, 'tasks');
    await expectNoAxeViolations(page, 'tasks (ar)');
    // Mine: the seeded "Manager approval INV-5100" (Phase 13), due in 2 days.
    await expect(page.getByRole('grid').first()).toContainText('الاستحقاق خلال يومين');
    await page.getByRole('button', { name: 'فتح Manager approval INV-5100' }).click();
    await expect(page.getByTestId('task-detail')).toBeVisible();
    await expect(page.getByTestId('task-detail')).toContainText('الاستحقاق خلال');
    await shot(page, 'task-detail');
    await expectNoAxeViolations(page, 'task detail (ar)');

    await page.getByRole('button', { name: /^الإشعارات/ }).first().click();
    await expect(page.getByTestId('notification').first()).toBeVisible();
    await page.waitForTimeout(600); // popover entry animation
    await shot(page, 'bell');
    await page.keyboard.press('Escape');

    // Review workbench: ivan (indexer, review.process); ar-SA browser, no stored preference, so Arabic from the browser.
    const ivanCtx = await page.context().browser()!.newContext({ locale: 'ar-SA' });
    const ivan = await ivanCtx.newPage();
    await ivan.goto(acme + '/');
    await ivan.locator('#username').fill('ivan');
    await ivan.locator('#password').fill('demo');
    await ivan.locator('#kc-login').click();
    await expect(ivan).toHaveURL(new RegExp(`^${acme}/`));
    await ivan.goto(acme + '/review');
    await expect(ivan.getByRole('heading', { level: 1 })).toBeVisible();
    await shot(ivan, 'review-queue');
    const item = ivan.getByRole('button', { name: /^فتح / }).first();
    if (await item.isVisible({ timeout: 10_000 }).catch(() => false)) {
      await item.click();
      await ivan.waitForTimeout(4000);
      await shot(ivan, 'review-item');
      await expectNoAxeViolations(ivan, 'review workbench (ar)');
    }
    await ivanCtx.close();

    // Admin pages (alice is not an admin: sign in as admin in a second context).
    const adminCtx = await page.context().browser()!.newContext({ locale: 'ar-SA' });
    const admin = await adminCtx.newPage();
    await admin.goto(acme + '/');
    await admin.locator('#username').fill('admin');
    await admin.locator('#password').fill('demo');
    await admin.locator('#kc-login').click();
    await expect(admin).toHaveURL(new RegExp(`^${acme}/`));
    // ar-SA browser, no stored preference: the app starts in Arabic.
    await expect(admin.locator('html')).toHaveAttribute('dir', 'rtl');
    for (const p of ['admin/users', 'admin/roles', 'admin/templates', 'admin/workflows', 'admin/pipeline']) {
      await admin.goto(`${acme}/${p}`);
      await expect(admin.getByRole('heading', { level: 1 })).toBeVisible();
      await admin.waitForTimeout(800);
      await shot(admin, p.replace('/', '-'));
    }
    await expectNoAxeViolations(admin, 'admin pipeline (ar)');
    await admin.goto(`${acme}/admin/users`);
    await expect(admin.locator('[dir="ltr"]').filter({ hasText: /@/ }).first()).toBeVisible();
    await adminCtx.close();
  });
});
