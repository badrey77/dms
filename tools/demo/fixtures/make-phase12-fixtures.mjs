#!/usr/bin/env node
/**
 * Generates the committed Phase 12 fixture (T12.90), deterministically: invoices/acme-4800.pdf, a one-page invoice with a text
 * layer (so extraction reads it at confidence 1, no OCR) laid out like the Phase 9 scans: "Invoice No: INV-4800", "Vendor: ...",
 * "Date: ...", "Total: 4 800,00". The probe (phase12-probe.mjs) builds its own copies with fresh invoice numbers through
 * `acmeInvoice`, so a run never trips the duplicate check of the Invoice template (vendor + invoice no).
 *
 *   node tools/demo/fixtures/make-phase12-fixtures.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const req = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { PDFDocument, StandardFonts } = req('pdf-lib');
const FIXED = new Date('2026-01-01T00:00:00Z');

/** `total` is the printed text ("4 800,00"); `stamp` goes in the document title only. */
export async function acmeInvoice({ no = 'INV-4800', vendor = 'Acme SA', date = '15/04/2026', total = '4 800,00', stamp = '' } = {}) {
  const d = await PDFDocument.create();
  d.setCreationDate(FIXED);
  d.setModificationDate(FIXED);
  d.setTitle(`Invoice ${no}${stamp}`);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const bold = await d.embedFont(StandardFonts.HelveticaBold);
  const p = d.addPage([595, 842]);
  p.drawText('INVOICE', { x: 60, y: 770, size: 28, font: bold });
  const lines = [`Invoice No: ${no}`, `Vendor: ${vendor}`, `Date: ${date}`];
  lines.forEach((t, i) => p.drawText(t, { x: 60, y: 700 - i * 34, size: 16, font }));
  p.drawText('Consulting services, April', { x: 60, y: 560, size: 16, font });
  p.drawText(`Total: ${total}`, { x: 60, y: 480, size: 24, font: bold });
  return d.save({ useObjectStreams: false });
}

if (process.argv[1]?.endsWith('make-phase12-fixtures.mjs')) {
  const dir = fileURLToPath(new URL('./invoices/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}acme-4800.pdf`, await acmeInvoice());
  console.log(`wrote ${dir}acme-4800.pdf`);
}
