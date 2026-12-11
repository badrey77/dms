#!/usr/bin/env node
/**
 * Generates the Phase 1 demo fixtures (T1.90) in this folder, deterministically, with no dependency:
 *   invoice-acme.pdf      3-page invoice INV-4471 (total 1,240.00 EUR)
 *   invoice-acme-v2.pdf   the corrected invoice (total 1,420.00 EUR), for the check-in step
 *   scan-receipt.png      a small "scanned" receipt image
 *   annual-report-120p.pdf  Phase 3 (T3.90): "Annual report", 120 pages of real text; "revenue" occurs
 *                         ANNUAL_REPORT_REVENUE_HITS times on the pages in ANNUAL_REPORT_REVENUE_PAGES
 *   eicar.pdf             the EICAR antivirus test string (NOT committed: antivirus software deletes it;
 *                         written on demand by `pnpm demo:phase1`, or `node generate.mjs --eicar`)
 * Usage: node tools/demo/fixtures/generate.mjs [--eicar]
 */
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));

/**
 * A minimal valid PDF (Helvetica text lines per page) with a correct xref table. `compress` deflates the page
 * content streams (FlateDecode); the Phase 1 fixtures stay uncompressed (byte-identical to before).
 */
export function makePdf(pages, { compress = false } = {}) {
  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  const catalog = add('');
  const pagesObj = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (const lines of pages) {
    const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
    const ops = ['BT', '/F1 12 Tf', '14 TL', '72 760 Td'];
    lines.forEach((l, i) => {
      if (i === 0) ops.push('/F1 20 Tf', `(${esc(l)}) Tj`, '/F1 12 Tf', 'T* T*');
      else ops.push(`(${esc(l)}) Tj`, 'T*');
    });
    ops.push('ET', '0.6 w 72 80 m 540 80 l S');
    const stream = ops.join('\n');
    // The document is assembled as a latin1 string, which round-trips the deflated bytes unchanged.
    const z = compress ? deflateSync(Buffer.from(stream, 'latin1')).toString('latin1') : null;
    const content = z
      ? add(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n${z}\nendstream`)
      : add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function invoice(total, note) {
  const head = ['ACME Corp - Invoice INV-4471', 'Date: 2026-11-30     Customer: Initech SA     Terms: 30 days'];
  return [
    [...head, '', 'Page 1 of 3 - Summary', '', 'Item                          Qty     Unit       Amount', 'Consulting (days)               8   120.00       960.00', 'Licences                        2    70.00       140.00', 'Support plan                    1   140.00       140.00'],
    [...head, '', 'Page 2 of 3 - Details', '', 'Consulting: on-site workshops, 2026-11-03 to 2026-11-14.', 'Licences: DMS Professional, 12 months.', 'Support plan: business hours, response < 4 h.'],
    [...head, '', 'Page 3 of 3 - Total', '', `TOTAL DUE: ${total} EUR`, note, '', 'IBAN FR76 3000 6000 0112 3456 7890 189'],
  ];
}

/** PNG encoder (RGB, 8-bit) for the receipt image. */
function png(width, height, pixel) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * (width * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** A grey "scanned" receipt: paper with text-like bars, a total line and deterministic noise. */
function receipt() {
  const W = 600;
  const H = 900;
  let seed = 4471;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const bars = [];
  for (let i = 0; i < 18; i++) bars.push({ y: 120 + i * 36, w: 180 + Math.floor(rnd() * 300) });
  return png(W, H, (x, y) => {
    const noise = Math.floor(rnd() * 18);
    const paper = x > 40 && x < W - 40 && y > 30 && y < H - 30;
    if (!paper) return [70 + noise, 70 + noise, 75 + noise];
    const inHeader = y > 60 && y < 90 && x > 150 && x < 450;
    const inBar = bars.some((b) => y >= b.y && y < b.y + 12 && x > 80 && x < 80 + b.w);
    const inTotal = y > 800 && y < 822 && x > 300 && x < 520;
    const ink = inHeader || inBar || inTotal;
    const v = ink ? 40 + noise : 238 - noise;
    return [v, v, v - 4];
  });
}

/** Pages of the annual report that mention "revenue" (once, or twice on the first and last of them). */
export const ANNUAL_REPORT_REVENUE_PAGES = [1, 4, 9, 17, 28, 42, 57, 73, 88, 100, 112, 119];
export const ANNUAL_REPORT_PAGES = 120;

/**
 * "Annual report" (Phase 3 demo): 120 pages of deterministic, readable text in chapters. Only the pages in
 * {@link ANNUAL_REPORT_REVENUE_PAGES} contain the word "revenue", so find-in-document has a known hit count.
 * Returns `{ pdf, revenueHits }`.
 */
export function annualReport() {
  let seed = 2026;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chapters = ['Letter from the CEO', 'Highlights of the year', 'Markets and customers', 'Operations', 'People and culture', 'Sustainability', 'Risk management', 'Corporate governance', 'Financial review', 'Notes to the accounts'];
  const subjects = ['The board', 'Our teams', 'The finance department', 'Each business unit', 'The audit committee', 'Our partners', 'The operations group', 'Customer support'];
  const verbs = ['reviewed', 'improved', 'reorganised', 'measured', 'simplified', 'documented', 'extended', 'monitored'];
  const objects = ['the order-to-cash process', 'supplier onboarding', 'the document archive', 'quarterly reporting', 'the service catalogue', 'internal controls', 'customer contracts', 'travel and expense policies'];
  const endings = ['across all regions.', 'ahead of plan.', 'with measurable results.', 'in close cooperation with Initech SA.', 'without new headcount.', 'during the second half.', 'as promised last year.', 'under the new framework.'];
  const revenueLines = [
    'Group revenue rose 8.4% to 412.6 million EUR, driven by services.',
    'Recurring revenue now makes up 61% of the total, up from 55%.',
    'Revenue from Initech SA and other key accounts grew by 12%.',
    'Services revenue in the Nordics doubled after the new contracts.',
    'Licence revenue was flat; maintenance renewals stayed above 95%.',
    'Revenue per employee reached 238,000 EUR (2025: 221,000 EUR).',
    'The revenue recognition policy is unchanged (IFRS 15, see note 4).',
    'Deferred revenue at year end was 37.9 million EUR.',
    'Revenue by segment: Services 58%, Software 31%, Hardware 11%.',
    'Currency effects reduced reported revenue by 0.6 percentage points.',
    'Revenue guidance for 2027 is 430 to 445 million EUR.',
    'In summary, revenue, margin and cash flow all met our targets.',
  ];
  const pages = [];
  let hits = 0;
  for (let n = 1; n <= ANNUAL_REPORT_PAGES; n++) {
    const chapter = chapters[Math.min(chapters.length - 1, Math.floor(((n - 1) / ANNUAL_REPORT_PAGES) * chapters.length))];
    const lines = [`ACME Corp - Annual report 2026`, `${chapter}  -  page ${n} of ${ANNUAL_REPORT_PAGES}`, ''];
    const r = ANNUAL_REPORT_REVENUE_PAGES.indexOf(n);
    for (let i = 0; i < 36; i++) {
      if (r >= 0 && i === 6) {
        lines.push(revenueLines[r]);
        hits += 1;
        if (r === 0 || r === ANNUAL_REPORT_REVENUE_PAGES.length - 1) {
          lines.push('We thank our customers: their trust is what our revenue measures.');
          hits += 1;
        }
        continue;
      }
      lines.push(i % 7 === 6 ? '' : `${pick(subjects)} ${pick(verbs)} ${pick(objects)} ${pick(endings)}`);
    }
    pages.push(lines);
  }
  return { pdf: makePdf(pages, { compress: true }), revenueHits: hits };
}

/** EICAR test file, assembled at runtime so the repository never contains the signature. */
export function eicarBytes() {
  const parts = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}', '$EICAR-STANDARD-ANTIVIRUS', '-TEST-FILE!$H+H*'];
  return Buffer.from(parts.join(''), 'ascii');
}

export function writeFixtures({ eicar = false } = {}) {
  writeFileSync(`${dir}invoice-acme.pdf`, makePdf(invoice('1,240.00', 'Thank you for your business.')));
  writeFileSync(`${dir}invoice-acme-v2.pdf`, makePdf(invoice('1,420.00', 'CORRECTED: support plan line was missing from the total.')));
  writeFileSync(`${dir}scan-receipt.png`, receipt());
  writeFileSync(`${dir}annual-report-120p.pdf`, annualReport().pdf);
  if (eicar) writeFileSync(`${dir}eicar.pdf`, eicarBytes());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFixtures({ eicar: process.argv.includes('--eicar') });
  console.log(`fixtures written to ${dir}`);
}
