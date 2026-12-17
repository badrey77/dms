import { expect, type Page } from '@playwright/test';

/**
 * Phase 9 journey steps (MASTER_PLAN Phase 9 demo script) shared by the mock-mode spec (`e2e/phase9.spec.ts`) and the real-stack demo
 * (`e2e/demo/phase9.demo.ts`). Roles and visible text only.
 */

export const reviewNav = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Review/ });

/** Opens an item of the queue by its document name. */
export async function openReviewItem(page: Page, name: string) {
  await reviewNav(page).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Review queue' })).toBeVisible();
  await page.getByRole('grid', { name: 'Review queue' }).getByRole('button', { name: `Open ${name}` }).click();
  await expect(page.getByTestId('review-workbench')).toBeVisible();
}

/** The centre of a field's box on the page, in viewport coordinates (the box scrolled into view first). */
export async function boxCenter(page: Page, fieldKey: string) {
  const box = page.getByTestId(`field-box-${fieldKey}`);
  await expect(box).toBeVisible();
  await box.scrollIntoViewIfNeeded();
  const b = (await box.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
}

/** Click-to-capture: the field must be focused, then a click on the word fills it. */
export async function captureByClick(page: Page, fieldKey: string, expected: RegExp) {
  const input = page.getByTestId(`review-field-${fieldKey}`).getByRole('textbox');
  await input.focus();
  const c = await boxCenter(page, fieldKey);
  await page.mouse.click(c.x, c.y);
  await expect(input).toHaveValue(expected);
  await expect(page.getByTestId(`review-field-${fieldKey}`).getByText('Entered by you')).toBeVisible();
}
