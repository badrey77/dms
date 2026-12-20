#!/usr/bin/env node
/**
 * Generates the committed Phase 11 fixture (T11.90), deterministically: hr-letter.pdf, a two-page HR letter with a text
 * layer holding a FAKE IBAN and a FAKE social security number on page 1.
 *
 *   node tools/demo/fixtures/make-phase11-fixtures.mjs
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const SSN = '123-45-6789';
export const IBAN = 'FR7630006000011234567890189';

const req = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { PDFDocument, StandardFonts } = req('pdf-lib');
const FIXED = new Date('2026-01-01T00:00:00Z');

/** `stamp` goes in the document title only (the probe makes every run a new document). */
export async function hrLetter(stamp = '') {
  const d = await PDFDocument.create();
  d.setCreationDate(FIXED);
  d.setModificationDate(FIXED);
  d.setTitle(`HR letter${stamp}`);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const p1 = d.addPage([595, 842]);
  const lines = [
    'Employment confirmation',
    '',
    'Employee: Jane Doe',
    `Social security number: ${SSN}`,
    `Bank account (IBAN): ${IBAN}`,
    '',
    'Dear Jane, we confirm your position as senior analyst',
    'starting on 1 March 2026. Your salary is paid monthly.',
  ];
  lines.forEach((t, i) => p1.drawText(t, { x: 60, y: 760 - i * 28, size: 14, font }));
  const p2 = d.addPage([595, 842]);
  ['Welcome aboard', 'Sincerely, the HR team'].forEach((t, i) => p2.drawText(t, { x: 60, y: 760 - i * 28, size: 14, font }));
  return d.save({ useObjectStreams: false });
}

if (import.meta.url === `file://${process.argv[1].replaceAll('\\', '/')}` || process.argv[1]?.endsWith('make-phase11-fixtures.mjs')) {
  const out = fileURLToPath(new URL('./hr-letter.pdf', import.meta.url));
  writeFileSync(out, await hrLetter());
  console.log(`wrote ${out}`);
}
