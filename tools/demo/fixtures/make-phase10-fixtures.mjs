#!/usr/bin/env node
/**
 * Generates the committed Phase 10 fixtures (T10.90), deterministically:
 *
 *  - bulk/manifest.csv   200 rows (file, folder, template, invoice_no, vendor); row 57 (CSV line 57) names the template "Invoce"
 *  - bulk/bulk.zip       the 200 one-page PDFs the manifest points at (docs/inv-001.pdf .. inv-200.pdf)
 *  - inbox/batch-with-separators.pdf   7 pages = 3 documents split by 2 separator sheets (Code 128 "DMS-SEPARATOR", drawn as vectors)
 *
 *   node tools/demo/fixtures/make-phase10-fixtures.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const req = createRequire(new URL('../../../packages/core/package.json', import.meta.url));
const { PDFDocument, StandardFonts, rgb } = req('pdf-lib');
const { zipSync } = req('fflate');
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
mkdirSync(here('./bulk'), { recursive: true });
mkdirSync(here('./inbox'), { recursive: true });
const FIXED = new Date('2026-01-01T00:00:00Z');

const VENDORS = ['Globex SARL', 'Initech', 'Umbrella SA', 'Hooli', 'Stark Industries'];

async function docPdf(lines) {
  const d = await PDFDocument.create();
  d.setCreationDate(FIXED);
  d.setModificationDate(FIXED);
  const font = await d.embedFont(StandardFonts.Helvetica);
  const p = d.addPage([420, 300]);
  lines.forEach((t, i) => p.drawText(t, { x: 40, y: 250 - i * 24, size: 14, font }));
  return d.save({ useObjectStreams: false });
}

// ---- Code 128 (set B) as vector bars -------------------------------------------------------------------------------
const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232',
  '122132', '122231', '113222', '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122',
  '321221', '312212', '322112', '322211', '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311',
  '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', '231131', '213113',
  '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224', '111422',
  '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111',
  '241112', '134111', '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121',
  '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412',
  '211214', '211232', '2331112',
];
function code128Modules(text) {
  const codes = [104]; // start B
  for (const ch of text) codes.push(ch.charCodeAt(0) - 32);
  let sum = 104;
  codes.slice(1).forEach((c, i) => (sum += c * (i + 1)));
  codes.push(sum % 103, 106); // checksum, stop
  return codes.flatMap((c) => [...PATTERNS[c]].map(Number));
}
function drawBarcode(page, text, x, y, width, height) {
  const widths = code128Modules(text);
  const unit = width / widths.reduce((a, b) => a + b, 0);
  let cx = x;
  widths.forEach((w, i) => {
    if (i % 2 === 0) page.drawRectangle({ x: cx, y, width: w * unit, height, color: rgb(0, 0, 0) });
    cx += w * unit;
  });
}

// ---- bulk -----------------------------------------------------------------------------------------------------------
const files = {};
const rows = ['file,folder,template,invoice_no,vendor'];
for (let n = 1; n <= 200; n++) {
  const no = String(n).padStart(3, '0');
  const vendor = VENDORS[n % VENDORS.length];
  const invoiceNo = `INV-2026-${String(1000 + n)}`;
  files[`docs/inv-${no}.pdf`] = new Uint8Array(await docPdf([`Invoice ${invoiceNo}`, `Vendor ${vendor}`, `Total ${(n * 12.5).toFixed(2)} EUR`]));
  rows.push(`docs/inv-${no}.pdf,/Finance/Bulk import,${n === 56 ? 'Invoce' : 'invoice'},${invoiceNo},${vendor}`);
}
writeFileSync(here('./bulk/manifest.csv'), rows.join('\n') + '\n');
writeFileSync(here('./bulk/bulk.zip'), zipSync(files, { mtime: FIXED, level: 6 }));

// ---- separators -----------------------------------------------------------------------------------------------------
const sep = await PDFDocument.create();
sep.setCreationDate(FIXED);
sep.setModificationDate(FIXED);
const font = await sep.embedFont(StandardFonts.Helvetica);
const content = (title) => {
  const p = sep.addPage([420, 300]);
  p.drawText(title, { x: 40, y: 250, size: 16, font });
};
const sheet = () => {
  const p = sep.addPage([420, 300]);
  p.drawText('SEPARATOR SHEET', { x: 40, y: 250, size: 16, font });
  drawBarcode(p, 'DMS-SEPARATOR', 40, 120, 340, 80);
  p.drawText('DMS-SEPARATOR', { x: 40, y: 100, size: 12, font });
};
content('Contract A, page 1');
content('Contract A, page 2');
sheet();
content('Delivery note B');
sheet();
content('Report C, page 1');
content('Report C, page 2');
writeFileSync(here('./inbox/batch-with-separators.pdf'), await sep.save({ useObjectStreams: false }));
console.log('wrote bulk/manifest.csv (200 rows, row 57 = Invoce), bulk/bulk.zip, inbox/batch-with-separators.pdf');
