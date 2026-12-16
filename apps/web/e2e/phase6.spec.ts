import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations, grid, gotoBrowse, openRow, row } from './support/phase1';
import {
  addNote,
  addStamp,
  annotationRows,
  annotationsTabJourney,
  bothView,
  bulkMoveTo,
  compareVersions,
  highlightWord,
  openInvoice,
  progressToast,
  redactBetween,
  shapes,
} from './support/phase6';

/**
 * Phase 6 journey on the mock build (VITE_MOCK=1, MSW in the browser, `dms.mock.sample=phase6` seed: ACME INV-4471 with
 * v1 and v2 and two annotations on v1, Finance / To file with four documents (one checked out by Bob), Finance /
 * Archive 2026, the four default stamps): the demo script's steps 1–5 (MASTER_PLAN Phase 6). axe runs on every new
 * route, tool mode and dialog.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;
const DOC = 'ACME INV-4471.pdf';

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

test('Phase 6 journey on mocks: annotations, annotations tab, redaction mark, compare, bulk move', async ({ page }) => {
  test.setTimeout(240_000);
  await signInAs(page, 'Alice Martin');

  // Step 1: Total → Highlight selection; a sticky note "check VAT"; the stamp APPROVED.
  await openInvoice(page, 'Acme Corp', DOC);
  await bothView(page, DOC);
  await expectNoAxeViolations(page, 'viewer with annotation tools');
  await highlightWord(page, DOC, 'Total');
  await expect(shapes(page, 'highlight').first()).toBeVisible();
  await addNote(page, DOC, 'check VAT');
  await expect(shapes(page, 'note').first()).toBeVisible();
  await addStamp(page, DOC, 'APPROVED');
  await expect(shapes(page, 'stamp').first()).toBeVisible();
  await expectNoAxeViolations(page, 'viewer with a highlight, a note and a stamp');

  // Step 2: the Annotations tab (keyboard focus, edit the note, delete the stamp, Show: notes off and on).
  await annotationsTabJourney(page, 'check VAT', 'check VAT again');

  // Step 3: Redact tool over the IBAN: a hatched "pending" mark, and the later-release notice.
  await redactBetween(page, DOC, 3, 'FR76', '189');

  // Step 4: Versions → Compare v1 and v2.
  await compareVersions(page, DOC);

  // v1 is read-only: its annotations are listed, the tools give way to a message.
  await page.getByRole('link', { name: `Back to ${DOC}` }).click();
  await page.getByRole('link', { name: /^v1 ?, view this version$/ }).click();
  await expect(page).toHaveURL(/[?&]v=1/);
  await page.getByRole('tab', { name: 'Annotations' }).click();
  await expect(page.getByTestId('annotations-readonly')).toBeVisible();
  await expect(annotationRows(page)).toHaveCount(2);
  await expect(annotationRows(page).getByRole('button', { name: /^(Edit|Delete)/ })).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Annotation tools' })).toHaveCount(0);
  await expectNoAxeViolations(page, 'viewer on v1, read-only annotations');

  // Step 5: Finance / To file: four documents selected, one is checked out → one progress toast, 3 moved, a result dialog.
  await gotoBrowse(page);
  await openRow(page, 'Acme Corp', 'Finance');
  await openRow(page, 'Finance', 'To file');
  await expect(grid(page, 'To file').getByRole('row')).toHaveCount(5); // header + 4
  await bulkMoveTo(page, 'To file', ['Contract draft.pdf', 'Receipt A.pdf', 'Receipt B.pdf', 'Receipt C.pdf'], ['Finance', 'Archive 2026']);
  await expect(progressToast(page, 4)).toBeVisible();
  const results = page.getByRole('dialog', { name: 'Move results' });
  await expect(results).toBeVisible({ timeout: 15_000 });
  await expect(results.getByText('3 done, 1 failed, 4 in total.')).toBeVisible();
  const failed = results.locator('tr[data-status="failed"]');
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText('Contract draft.pdf');
  await expect(failed).toContainText('The document is checked out.');
  await expectNoAxeViolations(page, 'bulk operation results');
  await results.getByRole('button', { name: 'Close' }).click();
  await expect(grid(page, 'To file').getByRole('row')).toHaveCount(2); // header + the failed one
  await expect(row(grid(page, 'To file'), 'Contract draft.pdf')).toBeVisible();

  // The three that moved are in Archive 2026; move them back with one operation (all succeed).
  await page.getByRole('treegrid', { name: 'Folder tree' }).getByRole('row', { name: 'Archive 2026', exact: true }).first().click();
  const archive = grid(page, 'Archive 2026');
  await expect(row(archive, 'Receipt A.pdf')).toBeVisible();
  await bulkMoveTo(page, 'Archive 2026', ['Receipt A.pdf', 'Receipt B.pdf', 'Receipt C.pdf'], ['Finance', 'To file']);
  await expect(progressToast(page, 3)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Moved 3 documents to “To file”')).toBeVisible({ timeout: 15_000 });
  await expect(row(archive, 'Receipt A.pdf')).toHaveCount(0);
});
