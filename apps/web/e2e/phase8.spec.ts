import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expectNoAxeViolations, grid, row } from './support/phase1';
import { chooseOcrLanguage, dropOnBrowse, expectDrawer, file, openFolderDoc, openTextView, stageItem } from './support/phase8';

/**
 * Phase 8 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase8`: Finance holds scan-arabic-letter.tif and
 * scan-contract-ocr.tif with OCR text, and bob has three failed jobs): the demo script's steps 1, 2, 3, 6 and 7 as far as the UI
 * goes (MASTER_PLAN Phase 8). The real OCR, conversion, resumable network drop (step 5) and the stream are real-stack only
 * (`pnpm demo:verify 8`). axe runs on every new route, dialog and menu.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase8');
    if (!localStorage.getItem('dms.mock.stageMs')) localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signInAsAdmin(page: Page) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: 'Sign in as Ada Admin' }).click();
  await expect(page.getByRole('button', { name: /^Ada Admin ?, account menu$/ })).toBeVisible();
}

async function gotoFinance(page: Page) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Browse' }).click();
  await row(grid(page, 'Acme Corp'), 'Finance').getByRole('rowheader').dblclick();
  await expect(grid(page, 'Finance')).toBeVisible();
}

test('upload drawer: drop opens it on the folder, OCR language is sent, a folder keeps its subfolders, My imports shows the stages', async ({ page }) => {
  test.setTimeout(120_000);
  await signInAsAdmin(page);
  await gotoFinance(page);

  // Step 1: drag a scan and a Word file onto Browse; the drawer opens with Finance as the destination.
  await dropOnBrowse(page, [file('scan-contract-ocr.tif', 'image/tiff'), file('memo.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')]);
  const dialog = await expectDrawer(page, 'Finance', ['scan-contract-ocr.tif', 'memo.docx']);
  await expectNoAxeViolations(page, 'upload drawer with files');

  // OCR language: inherited by default; Arabic and English for this upload.
  await expect(dialog.getByRole('button', { name: /OCR language/ })).toContainText('Inherited');
  await chooseOcrLanguage(page, dialog, 'Arabic and English');
  const ingestBodies: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/api\/v1\/ingest$/.test(r.url())) ingestBodies.push(r.postData() ?? '');
  });
  // Destination picker: a keyboard-operable tree.
  await dialog.getByRole('button', { name: 'Change destination…' }).click();
  await expect(dialog.getByRole('treegrid', { name: 'Destination folder' })).toBeVisible();
  await expectNoAxeViolations(page, 'upload drawer with the destination tree');
  await dialog.getByRole('button', { name: 'Change destination…' }).click();

  await dialog.getByRole('button', { name: 'Upload 2 files' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Finished: 2 added, 0 failed.', { timeout: 60_000 });
  expect(ingestBodies.length).toBe(2);
  for (const body of ingestBodies) expect(JSON.parse(body)).toMatchObject({ ocrLanguage: 'ara+eng' });
  await dialog.getByRole('button', { name: 'Close' }).click();

  // A folder with a subfolder keeps its structure under the destination.
  const root = mkdtempSync(join(tmpdir(), 'dms-p8-'));
  mkdirSync(join(root, 'inbox-batch', '2026'), { recursive: true });
  writeFileSync(join(root, 'inbox-batch', '2026', 'q1-report.pdf'), '%PDF-1.7 mock');
  writeFileSync(join(root, 'inbox-batch', 'cover.pdf'), '%PDF-1.7 mock');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Upload to Finance' });
  const chooser = page.waitForEvent('filechooser');
  await drawer.getByRole('button', { name: 'Choose a folder…' }).click();
  await (await chooser).setFiles(join(root, 'inbox-batch'));
  const selected = drawer.getByRole('list', { name: 'Selected files' });
  await expect(selected.getByText('inbox-batch/2026/q1-report.pdf')).toBeVisible();
  await drawer.getByRole('button', { name: 'Upload 2 files' }).click();
  await expect(drawer.getByRole('status')).toHaveText('Finished: 2 added, 0 failed.', { timeout: 60_000 });
  await drawer.getByRole('button', { name: 'Close' }).click();
  await row(grid(page, 'Finance'), 'inbox-batch').getByRole('rowheader').dblclick();
  await expect(row(grid(page, 'inbox-batch'), '2026')).toBeVisible();
  await expect(row(grid(page, 'inbox-batch'), 'cover.pdf')).toBeVisible();

  // Step 2: My imports lists the jobs with their stages (live: the stream, with polling as the fallback).
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My imports' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'My imports' })).toBeVisible();
  await expect(stageItem(page, 'scan-contract-ocr.tif', 'OCR')).toContainText('OCR: done', { timeout: 30_000 });
  await expect(stageItem(page, 'scan-contract-ocr.tif', 'classify')).toContainText('classify: skipped');
  await expect(stageItem(page, 'memo.docx', 'OCR')).toContainText('OCR: skipped');
  await expectNoAxeViolations(page, 'My imports with stages');
});

test('My imports follows a job stage by stage without reloading, and the realtime stream is opened once per tab', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('dms.mock.stageMs', '1500');
    // Counts the EventSources the app opens (resource timing only lists a stream when it ends).
    const Native = window.EventSource;
    (window as unknown as { __streams: number }).__streams = 0;
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        (window as unknown as { __streams: number }).__streams++;
      }
    } as typeof EventSource;
  });
  await signInAsAdmin(page);
  await gotoFinance(page);
  await dropOnBrowse(page, [file('scan-live-ocr.tif', 'image/tiff')]);
  const dialog = page.getByRole('dialog', { name: 'Upload to Finance' });
  await dialog.getByRole('button', { name: 'Upload 1 file' }).click();
  await dialog.getByRole('button', { name: /^(Stop and close|Close)$/ }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My imports' }).click();
  await expect(stageItem(page, 'scan-live-ocr.tif', 'normalize')).toContainText(/normalize: (in progress|done)/);
  await expect(stageItem(page, 'scan-live-ocr.tif', 'OCR')).toContainText('OCR: in progress', { timeout: 30_000 });
  await expect(stageItem(page, 'scan-live-ocr.tif', 'OCR')).toContainText('OCR: done', { timeout: 30_000 });
  // One EventSource for the tab, whatever the pages visited (client-side navigation only).
  const streams = await page.evaluate(() => (window as unknown as { __streams: number }).__streams);
  expect(streams).toBe(1);
});

test('Admin → Pipeline: figures, failed jobs, retry from a stage, filters, bulk retry', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAsAdmin(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Pipeline' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Pipeline' })).toBeVisible();
  const jobs = page.getByRole('grid', { name: 'Jobs' });
  await expect(jobs.getByTestId('pipeline-job-status').first()).toBeVisible();
  await expect(page.getByRole('table', { name: 'By stage' })).toBeVisible();
  await expectNoAxeViolations(page, 'admin pipeline');

  // Step 6: the job failed at ocr; Retry from ocr.
  const failed = row(jobs, 'ocrfail-lease-scan.tif');
  await expect(failed).toContainText('Failed at OCR: text recognition failed');
  await failed.getByRole('button', { name: 'Retry ocrfail-lease-scan.tif' }).click();
  await expect(page.getByRole('menuitem', { name: 'Retry from normalize' })).toBeVisible();
  await expectNoAxeViolations(page, 'admin pipeline, retry menu');
  await page.getByRole('menuitem', { name: 'Retry from OCR' }).click();
  await expect(page.getByText(/Retrying “ocrfail-lease-scan.tif” from OCR/)).toBeVisible();
  await expect(row(jobs, 'ocrfail-lease-scan.tif')).toHaveCount(0, { timeout: 15_000 });

  // Filter by stage, then retry the rest in bulk.
  await page.getByRole('button', { name: /Stage$/ }).click();
  await page.getByRole('option', { name: 'normalize', exact: true }).click();
  await expect(row(jobs, 'ocrfail-receipt-ocr.tif')).toHaveCount(0);
  await expect(row(jobs, 'convfail-report.docx')).toContainText('Failed at normalize');
  await page.getByRole('button', { name: /Stage$/ }).click();
  await page.getByRole('option', { name: 'All stages' }).click();
  await expect(row(jobs, 'ocrfail-receipt-ocr.tif')).toBeVisible();
  await row(jobs, 'convfail-report.docx').getByRole('checkbox').check({ force: true });
  await row(jobs, 'ocrfail-receipt-ocr.tif').getByRole('checkbox').check({ force: true });
  await page.getByRole('button', { name: /^Retry 2 selected$/ }).click();
  await expect(page.getByText(/\d+ retried, \d+ skipped/)).toBeVisible();
});

test('Arabic: Text view right to left with confidence, search with another alef form finds it with a right-to-left snippet', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAsAdmin(page);
  await openFolderDoc(page, 'Acme Corp', ['Finance'], 'scan-arabic-letter.tif');
  const text = await openTextView(page, 'scan-arabic-letter.tif');
  await expect(text.getByTestId('ocr-info')).toHaveText('Text read by OCR (ara+eng), confidence 91%');
  const body = text.locator('[data-source="ocr"]');
  await expect(body).toHaveAttribute('dir', 'rtl');
  await expect(text.getByText('عقد إيجار بين الطرفين')).toBeVisible();
  await expect(text.locator('[data-low-confidence="true"]').first()).toBeVisible();
  await expectNoAxeViolations(page, 'viewer, Arabic Text view');

  // Search: with and without diacritics, with a different alef form.
  for (const q of ['ايجار', 'إِيجَار', 'أيجار']) {
    await page.goto(`${acme}/search?q=${encodeURIComponent(q)}`);
    const hit = page.getByTestId('search-result').filter({ hasText: 'scan-arabic-letter.tif' });
    await expect(hit).toBeVisible();
    const snippet = hit.locator('bdi[dir="auto"]').filter({ has: page.locator('mark') }).first();
    await expect(snippet).toContainText('إيجار');
    expect(await snippet.evaluate((el) => getComputedStyle(el).direction)).toBe('rtl'); // dir=auto: the snippet reads right to left inside the left-to-right row
  }
  await expectNoAxeViolations(page, 'search results with an Arabic snippet');
});

test('OCR language: workspace default in Admin → Branding and the folder setting', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto(`${acme}/admin/branding`);
  await expect(page.getByRole('heading', { level: 2, name: 'OCR language' })).toBeVisible();
  await page.getByRole('button', { name: /OCR language/ }).click();
  await page.getByRole('option', { name: 'Arabic and English' }).click();
  await expectNoAxeViolations(page, 'branding with the OCR language');
  await page.getByRole('button', { name: 'Save', exact: true }).last().click();
  await expect(page.getByText('Default OCR language saved')).toBeVisible();

  await gotoFinance(page);
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Folder OCR language…' }).click();
  const dialog = page.getByRole('dialog', { name: 'OCR language of Finance' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /OCR language/ }).click();
  await page.getByRole('option', { name: 'Arabic', exact: true }).click();
  await expectNoAxeViolations(page, 'folder OCR language dialog');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('OCR language of “Finance” saved')).toBeVisible();
});
