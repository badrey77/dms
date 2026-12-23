import { expect, test, type Page } from '@playwright/test';
import { expectNoAxeViolations } from './support/phase1';
import { approveByTyping, auditJourney, dryRunSweep, expectDisposedDocument, openDisposed, proposeDue } from './support/phase15';

/**
 * Phase 15 journey on the mock build (VITE_MOCK=1, `dms.mock.sample=phase15`, clock 8 years ahead): rita sees the due invoices and the one held by
 * "Case 2026-17", proposes a batch (the held one is skipped), approves it by typing the code, the batch runs to Done, a destroyed invoice shows
 * the stub, the certificate and disabled actions; audrey filters the audit by actor and action, exports the CSV and verifies the chain.
 * The real stack is `pnpm demo:verify 15`. axe runs on every new screen.
 */
const PORT = process.env.E2E_PORT ?? '4173';
const acme = `http://acme.localhost:${PORT}`;

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    if (!localStorage.getItem('dms.mock.sample')) localStorage.setItem('dms.mock.sample', 'phase15');
  });
});

async function signInAs(page: Page, displayName: string) {
  await page.goto(`${acme}/auth/login?returnTo=%2F`);
  await page.getByRole('button', { name: `Sign in as ${displayName}` }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^${displayName} ?, account menu$`) })).toBeVisible();
}

test('the five steps of the Phase 15 demo script', async ({ page }) => {
  test.setTimeout(150_000);
  await signInAs(page, 'Rita Records');
  const reason = 'Under legal hold: Case 2026-17';

  // 1. Due list with the exclusion, the dry run, a batch.
  await dryRunSweep(page, reason);
  const code = await proposeDue(page, { heldReason: reason });

  // 2. Approve by typing the code; the worker (the mock) runs it to Done.
  await approveByTyping(page, code);

  // 3. A destroyed invoice: stub, certificate, disabled actions.
  await openDisposed(page, 'INV-5002.pdf');
  await expectDisposedDocument(page, code, 'INV-7Y');

  // 5. Audrey: audit explorer.
  await page.getByRole('button', { name: /^Rita Records ?, account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await signInAs(page, 'Audrey Auditor');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Retention due' })).toHaveCount(0);
  await auditJourney(page, { query: 'Rita', option: /Rita Records/ }, 'document.disposed');
  await expectNoAxeViolations(page, 'audit explorer filtered');
});
