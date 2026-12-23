import { expect, test, type Browser, type Page } from '@playwright/test';
import { boxCenter } from './support/phase9';
import { expectNoAxeViolations } from './support/phase1';
import { openInvoice, shapes } from './support/phase6';

/**
 * Arabic / right-to-left interface on the mock build (VITE_MOCK=1): the browser language is Arabic, so the app starts in
 * العربية with <html dir="rtl">. Walks sign-in → browse → document viewer (the page and its annotation geometry stay left to
 * right, identical to the English run) → search with an Arabic query → task inbox → review workbench (click-to-capture) →
 * admin. axe runs on every screen. Run with `E2E_PORT=4391 pnpm exec playwright test rtl.spec.ts --reporter=line`.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const DOC = 'ACME INV-4471.pdf';

test.use({ locale: 'ar-SA' });

const useSample = (sample: string) => async ({ context }: { context: import('@playwright/test').BrowserContext }) => {
  await context.addInitScript((s) => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', s);
    localStorage.setItem('dms.mock.stageMs', '200');
  }, sample);
};

async function signInAr(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `سجّل الدخول باسم ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?، قائمة الحساب$`) })).toBeVisible();
}

const mainNav = (page: Page) => page.getByRole('navigation', { name: 'الرئيسية' });
const navLink = (page: Page, href: string) => mainNav(page).locator(`a[href="${href}"]`);

async function openRowAr(page: Page, folderName: string, name: string) {
  const g = page.getByRole('grid', { name: `محتويات ${folderName}` });
  await g.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) }).getByRole('rowheader').dblclick();
}

/** Where the first annotation of the page sits, as fractions of the page box (must not depend on the interface direction). */
async function annotationFractions(page: Page) {
  const shape = shapes(page).first();
  await expect(shape).toBeVisible();
  const pageBox = (await page.locator('[data-page="1"]').boundingBox())!;
  const b = (await shape.boundingBox())!;
  return { x: (b.x - pageBox.x) / pageBox.width, y: (b.y - pageBox.y) / pageBox.height, w: b.width / pageBox.width, h: b.height / pageBox.height };
}

async function englishFractions(browser: Browser) {
  const ctx = await browser.newContext({ locale: 'en-US' });
  await ctx.addInitScript(() => {
    localStorage.setItem('dms.mock.sample', 'phase6');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
  const page = await ctx.newPage();
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: 'Sign in as Alice Martin' }).click();
  await expect(page.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeVisible();
  await openInvoice(page, 'Acme Corp', DOC);
  await page.goto(`${page.url()}${page.url().includes('?') ? '&' : '?'}v=1`);
  const f = await annotationFractions(page);
  await ctx.close();
  return f;
}

test.describe('phase6 sample', () => {
  test.beforeEach(useSample('phase6'));

  test('sign-in, layout mirrored, browse, viewer keeps the page and annotations left to right', async ({ page, browser }) => {
    test.setTimeout(180_000);
    const english = await englishFractions(browser);

    await signInAr(page, 'Alice Martin');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.getByRole('heading', { level: 1, name: 'مرحبًا، Alice Martin' })).toBeVisible();

    // Side navigation on the right, content on the left.
    const nav = (await mainNav(page).boundingBox())!;
    const main = (await page.getByRole('main').boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(nav.x).toBeGreaterThan(main.x);
    expect(nav.x + nav.width).toBeGreaterThan(viewport.width - 4);
    await expectNoAxeViolations(page, 'home in Arabic');

    // Browse.
    await navLink(page, '/browse').click();
    await expect(page.getByRole('grid', { name: 'محتويات Acme Corp' })).toBeVisible();
    await expectNoAxeViolations(page, 'browse in Arabic');
    await openRowAr(page, 'Acme Corp', 'Finance');
    await openRowAr(page, 'Finance', 'Invoices 2026');
    await expectNoAxeViolations(page, 'browse, subfolder in Arabic');
    await openRowAr(page, 'Invoices 2026', DOC);
    await expect(page.getByRole('heading', { level: 1, name: DOC })).toBeVisible();

    // Viewer: v1 has two annotations; the page and their geometry are identical to the English run.
    await page.goto(`${page.url()}${page.url().includes('?') ? '&' : '?'}v=1`);
    await expect(page.getByTestId('page-scroller')).toHaveAttribute('dir', 'ltr');
    const arabic = await annotationFractions(page);
    for (const k of ['x', 'y', 'w', 'h'] as const) expect(Math.abs(arabic[k] - english[k]), `annotation ${k}`).toBeLessThan(0.01);
    const scroller = (await page.getByTestId('page-scroller').boundingBox())!;
    const pg = (await page.locator('[data-page="1"]').boundingBox())!;
    expect(Math.abs(pg.x + pg.width / 2 - (scroller.x + scroller.width / 2))).toBeLessThan(8); // page centred, not shifted to the right edge
    // The previous/next page chevrons are mirrored.
    const prev = page.getByRole('button', { name: 'الصفحة السابقة' });
    expect(await prev.locator('svg').evaluate((el) => getComputedStyle(el).scale)).toBe('-1 1');
    await expectNoAxeViolations(page, 'viewer in Arabic');
  });
});

test.describe('phase8 sample', () => {
  test.beforeEach(useSample('phase8'));

  test('search with an Arabic query, admin page', async ({ page }) => {
    test.setTimeout(120_000);
    await signInAr(page, 'Ada Admin');
    await page.goto(`${acme}/search?q=${encodeURIComponent('ايجار')}`);
    const hit = page.getByTestId('search-result').filter({ hasText: 'scan-arabic-letter.tif' });
    await expect(hit).toBeVisible();
    const snippet = hit.locator('bdi[dir="auto"]').filter({ has: page.locator('mark') }).first();
    await expect(snippet).toContainText('إيجار');
    expect(await snippet.evaluate((el) => getComputedStyle(el).direction)).toBe('rtl');
    await expectNoAxeViolations(page, 'search in Arabic');

    await navLink(page, '/admin/users').click();
    await expect(page.getByRole('heading', { level: 1, name: 'المستخدمون' })).toBeVisible();
    await expectNoAxeViolations(page, 'admin users in Arabic');
    // Emails stay left to right inside the Arabic row.
    await expect(page.locator('bdi[dir="ltr"]').first()).toBeVisible();
  });
});

test.describe('phase12 sample', () => {
  test.beforeEach(useSample('phase12'));

  test('task inbox', async ({ page }) => {
    await signInAr(page, 'Maria Garcia');
    await navLink(page, '/tasks').click();
    await expect(page.getByRole('heading', { level: 1, name: 'المهام' })).toBeVisible();
    await expect(page.getByRole('grid').first()).toBeVisible();
    await expectNoAxeViolations(page, 'task inbox in Arabic');
  });
});

test.describe('phase9 sample', () => {
  test.beforeEach(useSample('phase9'));

  test('review workbench: click-to-capture works right to left', async ({ page }) => {
    test.setTimeout(120_000);
    await signInAr(page, 'Ivan Indexer');
    await navLink(page, '/review').click();
    await expect(page.getByRole('heading', { level: 1, name: 'طابور المراجعة' })).toBeVisible();
    await expectNoAxeViolations(page, 'review queue in Arabic');
    await page.getByRole('grid', { name: 'طابور المراجعة' }).getByRole('button', { name: 'فتح invoice-acme-faint.png' }).click();
    await expect(page.getByTestId('review-workbench')).toBeVisible();
    await expect(page.getByTestId('review-page')).toHaveAttribute('data-loaded', 'true');
    await expect(page.getByTestId('review-page-scroller')).toHaveAttribute('dir', 'ltr');
    // Click-to-capture: focus the field, click the word on the page (page coordinates are left to right).
    const input = page.getByTestId('review-field-vendor').getByRole('textbox');
    await input.focus();
    const c = await boxCenter(page, 'vendor');
    await page.mouse.click(c.x, c.y);
    await expect(input).toHaveValue(/Acme/);
    await expect(page.getByTestId('review-field-vendor').getByText('أدخلته أنت')).toBeVisible();
    const scroller = (await page.getByTestId('review-page-scroller').boundingBox())!;
    expect(c.x).toBeGreaterThan(scroller.x);
    expect(c.x).toBeLessThan(scroller.x + scroller.width);
    await expectNoAxeViolations(page, 'review workbench in Arabic');
  });
});

test.describe('phase14 sample', () => {
  test.beforeEach(useSample('phase14'));

  test('records: retention and legal holds screens, Legal hold / Record pills and the disabled-action reasons', async ({ page }) => {
    test.setTimeout(90_000);
    await signInAr(page, 'Rita Records');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await navLink(page, '/admin/retention').click();
    await expect(page.getByRole('heading', { level: 1, name: 'الاحتفاظ' })).toBeVisible();
    await expectNoAxeViolations(page, 'retention in Arabic');
    await navLink(page, '/records/legal-holds').click();
    await expect(page.getByRole('heading', { level: 1, name: 'الحجز القانوني' })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'Audit 2025' })).toBeVisible();
    await expectNoAxeViolations(page, 'legal holds in Arabic');

    // The sample: the hold "Audit 2025" holds INV-5001, INV-5003 is a declared record (Finance / Invoices 2026).
    const ids = await page.evaluate(async () => {
      const get = async (u: string) => (await fetch(u, { credentials: 'same-origin' })).json();
      const child = async (id: string, name: string) => (await get(`/api/v1/folders/${id}/children?limit=200`)).items.find((i: { name: string }) => i.name === name);
      const root = await get('/api/v1/folders/root');
      const folder = await child((await child(root.id, 'Finance')).id, 'Invoices 2026');
      return { folder: folder.id as string, held: (await child(folder.id, 'INV-5001.pdf')).id as string, record: (await child(folder.id, 'INV-5003 Globex.pdf')).id as string };
    });
    await page.goto(`${acme}/browse/${ids.folder}`);
    const g = page.getByRole('grid', { name: 'محتويات Invoices 2026' });
    await expect(g.getByText('حجز قانوني', { exact: true }).first()).toBeVisible();
    await expect(g.getByText('سجل', { exact: true }).first()).toBeVisible();
    await expectNoAxeViolations(page, 'browse with records pills in Arabic');

    await page.goto(`${acme}/documents/${ids.held}`);
    await expect(page.getByText('تحت الحجز القانوني: Audit 2025').first()).toBeVisible();
    await page.goto(`${acme}/documents/${ids.record}`);
    const checkOut = page.getByRole('button', { name: 'سحب للتحرير' });
    await expect(checkOut).toBeDisabled();
    await expect(checkOut).toHaveAccessibleDescription(/سجل: المحتوى مجمّد/);
    await expectNoAxeViolations(page, 'a record in the viewer in Arabic');
  });
});

test.describe('phase15 sample', () => {
  test.beforeEach(useSample('phase15'));

  test('records: retention due, dispositions and audit explorer in Arabic', async ({ page }) => {
    test.setTimeout(90_000);
    await signInAr(page, 'Rita Records');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await navLink(page, '/records/due').click();
    await expect(page.getByRole('heading', { level: 1, name: 'استحقاق الاحتفاظ' })).toBeVisible();
    await expect(page.getByText('تحت الحجز القانوني: Case 2026-17').first()).toBeVisible();
    await expectNoAxeViolations(page, 'retention due in Arabic');
    await page.getByRole('button', { name: 'إنشاء دفعة من كل المؤهلة' }).click();
    await page.getByRole('link', { name: /^فتح الدفعة DB-/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'الإتلاف' })).toBeVisible();
    await expect(page.getByTestId('batch-detail')).toBeVisible();
    await expectNoAxeViolations(page, 'dispositions in Arabic');
    await page.getByRole('button', { name: 'اعتماد', exact: true }).click();
    await expectNoAxeViolations(page, 'approve dialog in Arabic');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Rita Records ?، قائمة الحساب$/ }).click();
    await page.getByRole('menuitem', { name: 'تسجيل الخروج' }).click();
    await signInAr(page, 'Audrey Auditor');
    await navLink(page, '/admin/audit').click();
    await expect(page.getByRole('heading', { level: 1, name: 'التدقيق' })).toBeVisible();
    await expect(page.getByTestId('audit-loaded')).toContainText('200');
    await expectNoAxeViolations(page, 'audit explorer in Arabic');
  });
});
