import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import { boxCenter, captureByClick, openReviewItem, reviewNav } from './support/phase9';

/**
 * Phase 9 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase9`): two invoices wait in the review queue (one claimed by
 * Maria), ivan is the reviewer, Ada administers the template rules. The demo script's steps 3 and 4 and the template rules editor; the real
 * pipeline (upload, OCR, classify, extract, step 2 and the search of step 5) is real-stack only (`pnpm demo:verify 9`). axe runs on every
 * new route and dialog.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase9');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('review queue and workbench: badge, reason, focus on vendor, click-to-capture, drag, Ctrl+Enter resolves the item', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAs(page, 'Ivan Indexer');

  // Step 3: the queue, with its badge and the claim of someone else.
  await expect(page.getByTestId('nav-badge')).toHaveText(/2/);
  await reviewNav(page).click();
  const grid = page.getByRole('grid', { name: 'Review queue' });
  await expect(grid.getByText('Low confidence: vendor 62%')).toBeVisible();
  await expect(grid.getByText(/Maria Garcia, until/)).toBeVisible();
  await expectNoAxeViolations(page, 'review queue');

  await grid.getByRole('button', { name: 'Open invoice-acme-faint.png' }).click();
  await expect(page.getByTestId('review-reasons')).toContainText('Low confidence: Vendor 62%');
  const vendor = page.getByTestId('review-field-vendor').getByRole('textbox');
  await expect(vendor).toBeFocused();
  await expect(page.getByTestId('review-lease')).toContainText('Yours until');
  await expect(page.getByTestId('review-page')).toHaveAttribute('data-loaded', 'true');
  // The page is zoomed to the vendor box and the box is in view.
  await expect(page.getByText('150%')).toBeVisible();
  const box = await boxCenter(page, 'vendor');
  const scroller = (await page.getByTestId('review-page-scroller').boundingBox())!;
  expect(box.y).toBeGreaterThan(scroller.y);
  expect(box.y).toBeLessThan(scroller.y + scroller.height);
  await expectNoAxeViolations(page, 'review workbench');

  // Hover links the field and its box both ways.
  await page.getByTestId('review-field-invoice_no').hover();
  await expect(page.getByTestId('field-box-invoice_no')).toHaveAttribute('data-active', 'true');

  // Step 4: click the vendor name on the page; then drag a box over the amount.
  await captureByClick(page, 'vendor', /^Acme$|^Acme SA$|^Acme 5A$|Acme/);
  await expect(page.getByTestId('review-draft-status')).toHaveText('Draft saved');
  const amountInput = page.getByTestId('review-field-amount').getByRole('textbox').first();
  await amountInput.focus();
  const a = await boxCenter(page, 'amount');
  await page.mouse.move(a.box.x - 4, a.box.y - 4);
  await page.mouse.down();
  await page.mouse.move(a.box.x + a.box.width + 4, a.box.y + a.box.height + 4, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByTestId('review-field-amount').getByText('Entered by you')).toBeVisible();

  // The keyboard alternative: pick the words from the page text.
  await page.getByTestId('review-field-vendor').getByRole('textbox').focus();
  await page.getByRole('button', { name: 'Pick words from the page text' }).click();
  const dialog = page.getByRole('dialog', { name: 'Words on the page' });
  await expectNoAxeViolations(page, 'words dialog');
  await dialog.getByRole('button', { name: 'Acme', exact: true }).click();
  await dialog.getByRole('button', { name: 'SA', exact: true }).click();
  await dialog.getByRole('button', { name: 'Use 2 word(s)' }).click();
  await expect(page.getByTestId('review-field-vendor').getByRole('textbox')).toHaveValue('Acme SA');

  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Review queue' })).toBeVisible();
  await expect(page.getByRole('grid', { name: 'Review queue' })).not.toContainText('invoice-acme-faint.png');
  await expect(page.getByTestId('nav-badge')).toHaveText(/1/);
});

test('the item claimed by someone else opens read-only; losing the lease while editing says so', async ({ page }) => {
  test.setTimeout(60_000);
  await signInAs(page, 'Ivan Indexer');
  await openReviewItem(page, 'invoice-globex-0003.png');
  await expect(page.getByText('You no longer hold this item')).toBeVisible();
  await expect(page.getByText(/Maria Garcia holds it until/)).toBeVisible();
  await expectNoAxeViolations(page, 'workbench of an item claimed by someone else');

  // Own item: the autosave answers 409 (the lease ended), the workbench locks and says why.
  await reviewNav(page).click();
  await openReviewItem(page, 'invoice-acme-faint.png');
  await page.evaluate(() => localStorage.setItem('dms.mock.review.leaseLost', '1'));
  await page.getByTestId('review-field-vendor').getByRole('textbox').fill('Acme Corporation');
  await expect(page.getByRole('alert').filter({ hasText: 'You no longer hold this item' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit' })).toBeDisabled();
});

test('reject asks for a reason and confirms; re-extracting asks first', async ({ page }) => {
  test.setTimeout(60_000);
  await signInAs(page, 'Ivan Indexer');
  await openReviewItem(page, 'invoice-acme-faint.png');
  await page.getByRole('button', { name: 'Reject' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reject this document' });
  await expectNoAxeViolations(page, 'reject dialog');
  await expect(dialog.getByRole('button', { name: 'Reject' })).toBeDisabled();
  await dialog.getByRole('textbox', { name: /Reason/ }).fill('Not an invoice');
  await dialog.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Review queue' })).toBeVisible();
  await expect(page.getByRole('grid', { name: 'Review queue' })).not.toContainText('invoice-acme-faint.png');
});

test('template auto-filing rules: edit, server errors on the field, barcode marked not available, test against a document', async ({ page }) => {
  test.setTimeout(90_000);
  await signInAs(page, 'Ada Admin');
  await page.goto(`${acme}/admin/templates`);
  await page.getByRole('link', { name: 'Invoice' }).click();
  await page.getByRole('link', { name: 'Auto-filing' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Auto-filing: Invoice' })).toBeVisible();
  await expect(page.getByText('Not available yet').first()).toBeVisible();
  await expectNoAxeViolations(page, 'template rules editor');

  const threshold = page.getByRole('textbox', { name: /Threshold/ });
  await threshold.fill('2');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Must be between 0 and 1')).toBeVisible();
  await threshold.fill('0.7');
  await page.getByRole('button', { name: 'Add a keyword' }).click();
  await page.getByRole('textbox', { name: 'Pattern' }).last().fill('amount due');
  await page.locator('[data-testid="hints-vendor"] summary').click();
  await page.getByTestId('hints-vendor').getByRole('textbox', { name: 'Label text' }).fill('Supplier:');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Rules saved')).toBeVisible();

  await page.getByRole('textbox', { name: 'Find a document by name' }).fill('invoice-acme');
  await page.getByRole('button', { name: 'invoice-acme-faint.png' }).click();
  await page.getByRole('button', { name: 'Test with invoice-acme-faint.png' }).click();
  await expect(page.getByTestId('rules-test-result')).toContainText('Best match: Invoice');
  await expectNoAxeViolations(page, 'template rules test result');
});
