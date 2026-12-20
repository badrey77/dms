import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import { openInvoice } from './support/phase6';
import { pagesRegion, textRegion } from './support/phase3';

/**
 * Phase 11 journey on the mock build (docs/demo/phase-11.md): alice finds a phrase, marks it and applies the redactions with a reason;
 * the switcher offers Original | Redacted r1; a caller without "view unredacted" (mock knob `dms.mock.noUnredacted`) has no Original
 * option and no match in the redacted text. axe runs on the toolbar, both dialogs and the redacted view.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const DOC = 'ACME INV-4471.pdf';
const PHRASE = '2026-12-31';

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase6');
    localStorage.setItem('dms.mock.stageMs', '200');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('Phase 11 on mocks: find & redact, apply with a reason, switcher, and the caller without view unredacted', async ({ page }) => {
  test.setTimeout(180_000);
  await signInAs(page, 'Alice Martin');
  await openInvoice(page, 'Acme Corp', DOC);
  await expectNoAxeViolations(page, 'viewer with the redaction buttons');

  await page.getByRole('button', { name: 'Find & redact…' }).click();
  const find = page.getByRole('dialog', { name: 'Find and redact' });
  await find.getByRole('textbox', { name: 'Text to find' }).fill(PHRASE);
  await find.getByRole('button', { name: 'Search' }).click();
  await expect(find.getByRole('list', { name: 'Matches' }).getByRole('checkbox')).toHaveCount(1);
  await find.getByRole('button', { name: 'Select all' }).click();
  await expectNoAxeViolations(page, 'find and redact dialog');
  await find.getByRole('button', { name: 'Mark 1 match' }).click();
  await expect(page.getByTestId('pending-count')).toHaveText('(1)');

  await page.getByRole('button', { name: /^Apply redactions/ }).click();
  const apply = page.getByRole('dialog', { name: 'Apply redactions' });
  await apply.getByRole('textbox', { name: /Reason/ }).fill('GDPR');
  await expectNoAxeViolations(page, 'apply redactions dialog');
  await apply.getByRole('button', { name: 'Apply 1 redaction' }).click();
  await expect(page.getByTestId('redaction-progress')).toBeVisible();
  await expectNoAxeViolations(page, 'redaction progress');

  const switcher = page.getByRole('radiogroup', { name: 'Copy shown' });
  await expect(switcher.getByRole('radio', { name: 'Redacted r1' })).toBeChecked({ timeout: 15_000 });
  await expect(switcher.getByRole('radio', { name: 'Original' })).toBeVisible();
  await expect(page.getByTestId('pending-count')).toHaveText('(0)');
  await page.getByRole('radio', { name: 'Both', exact: true }).click();
  await expect(textRegion(page, DOC)).not.toContainText(PHRASE);
  await expect(pagesRegion(page, DOC)).toBeVisible();
  await expectNoAxeViolations(page, 'viewer on the redacted copy');
  await switcher.getByText('Original', { exact: true }).click();
  await expect(textRegion(page, DOC)).toContainText(PHRASE);

  // Same document for a caller without "view unredacted": no Original option, the redacted text only.
  await page.evaluate(() => localStorage.setItem('dms.mock.noUnredacted', '1'));
  await openInvoice(page, 'Acme Corp', DOC); // client-side navigation: a reload would reset the in-memory mock
  await expect(page.getByTestId('rendition-label')).toHaveText('Redacted r1');
  await expect(page.getByRole('radio', { name: 'Original' })).toHaveCount(0);
  await page.getByRole('radio', { name: 'Both', exact: true }).click();
  await expect(textRegion(page, DOC)).toBeVisible();
  await expect(textRegion(page, DOC)).not.toContainText(PHRASE);
  await expectNoAxeViolations(page, 'viewer without view unredacted');
});
