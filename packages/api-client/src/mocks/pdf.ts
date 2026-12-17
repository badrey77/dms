/**
 * Real, tiny PDFs for the mock world, so pdf.js renders genuine pages on the mock build (T3.40), and the matching
 * text layer (`GET …/pages/{n}/text`, T3.23) with exact word boxes. Pages use the standard Courier font: every
 * glyph is 0.6 em wide, so word boxes are computed exactly, without font metrics.
 */
import type { PageText } from '../generated/model';

export const PDF_PAGE_W = 612; // US Letter, points
export const PDF_PAGE_H = 792;
const MARGIN_X = 72;
const TOP = 76;
const COURIER_ADVANCE = 0.6;

export interface MockLine {
  text: string;
  size: number;
}

interface PlacedLine extends MockLine {
  /** Baseline, PDF user space (origin bottom-left). */
  baseline: number;
}

/** Lines of mock content for page `n` of a document (deterministic). `revision` = the version whose content it is. */
export function mockPageLines(docName: string, pageNo: number, pageCount: number, revision: number): MockLine[] {
  const title = docName.replace(/\.[a-z0-9]+$/i, '');
  const lines: MockLine[] = [
    { text: title, size: 18 },
    { text: `Sheet ${pageNo}/${pageCount} - content revision ${revision}`, size: 10 },
  ];
  const body = /annual report/i.test(title) ? annualReport(pageNo) : /inv-?\d+/i.test(title) ? invoice(title, revision, pageNo) : generic(pageNo);
  for (const text of body) lines.push({ text, size: 11 });
  return lines;
}

function annualReport(n: number): string[] {
  const chapter = Math.ceil(n / 10);
  const lines = [`Chapter ${chapter} - section ${n}`, ''];
  if (n === 1) {
    lines.push('Group revenue rose to 412 million in 2026.', 'Recurring revenue now makes up 61 percent of sales.');
  } else if (n % 3 === 1) {
    lines.push(`Segment ${n} revenue grew by ${(n % 9) + 2} percent year on year.`);
  } else {
    lines.push(`Operating costs in area ${n} were stable over the year.`);
  }
  lines.push(
    'The board reviewed the outlook, the risks and the',
    'capital plan, and approved the dividend policy.',
    '',
    `Headcount at the end of the period: ${1200 + n * 7}.`,
    'Cash conversion stayed above the target range.',
  );
  return lines;
}

function invoice(title: string, revision: number, n: number): string[] {
  // Phase 6 seed ("ACME INV-4471"): a total on page 1 and the bank details on page 3 (the redaction demo).
  const acme = /^acme inv-4471/i.test(title);
  if (n === 3 && acme) return ['Payment details', '', 'IBAN FR76 3000 6000 0112 3456 7890 189', 'Late payments bear interest at the legal rate.'];
  if (n > 1) return [`Terms and conditions, part ${n - 1}`, '', 'Payment is due within 30 days of the invoice date.', 'Late payments bear interest at the legal rate.'];
  // Phase 5 seed: invoices named after another vendor ("INV-5003 Globex.pdf") carry that vendor.
  const vendor = /globex/i.test(title) ? 'Globex Ltd, 3 Harbour Road, Leeds' : /initech/i.test(title) ? 'Initech Inc, 40 Main Street, Austin' : 'Acme SA, 12 rue des Lilas, Lyon';
  return [
    `Invoice ${title.replace(/^.*?(INV-?\d+).*$/i, '$1')}`,
    `Vendor: ${vendor}`,
    '',
    revision === 1 ? 'Amount: 1 240,00 EUR (VAT 20 percent)' : `Amount: 1 488,00 EUR (VAT 20 percent, corrected r${revision})`,
    'Due date: 2026-12-31',
    ...(acme ? ['', revision === 1 ? 'Total 1 240,00 EUR' : 'Total 1 488,00 EUR'] : []),
  ];
}

function generic(n: number): string[] {
  return [`Section ${n}`, '', 'This page is part of the mock document set.', 'Search, select and copy work on its text.'];
}

function place(lines: MockLine[]): PlacedLine[] {
  let y = PDF_PAGE_H - TOP;
  return lines.map((l) => {
    y -= l.size * 1.45;
    return { ...l, baseline: y };
  });
}

/** The text layer for a page: text plus words with normalised boxes (0–1, top-left origin). */
export function mockPageText(lines: MockLine[], pageNo: number): PageText {
  const words: PageText['words'] = [];
  for (const l of place(lines)) {
    const advance = COURIER_ADVANCE * l.size;
    const re = /\S+/g;
    for (let m = re.exec(l.text); m; m = re.exec(l.text)) {
      const x = MARGIN_X + m.index * advance;
      const top = l.baseline + l.size * 0.78; // ascender
      words.push({
        t: m[0],
        x: round(x / PDF_PAGE_W),
        y: round((PDF_PAGE_H - top) / PDF_PAGE_H),
        w: round((m[0].length * advance) / PDF_PAGE_W),
        h: round((l.size * 1.0) / PDF_PAGE_H),
      });
    }
  }
  return { pageNo, text: lines.map((l) => l.text).join('\n'), words, confidence: null, source: 'text_layer', truncated: false };
}

const round = (v: number) => Math.round(v * 1e5) / 1e5;

const escapePdf = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, '?');

function contentStream(lines: MockLine[]): string {
  const ops: string[] = ['0.85 0.83 0.80 rg', `${MARGIN_X} ${PDF_PAGE_H - TOP + 6} ${PDF_PAGE_W - 2 * MARGIN_X} 2 re f`, '0.11 0.14 0.19 rg'];
  for (const l of place(lines)) {
    if (!l.text) continue;
    ops.push(`BT /F1 ${l.size} Tf ${MARGIN_X} ${l.baseline.toFixed(2)} Td (${escapePdf(l.text)}) Tj ET`);
  }
  return ops.join('\n');
}

/** Builds a PDF 1.4 file (catalog, pages, Courier, one content stream per page, xref) as bytes. */
export function buildMockPdf(pages: MockLine[][]): Uint8Array {
  const objects: string[] = [];
  const n = pages.length;
  // 1 catalog, 2 pages, 3 font, then (page, content) pairs.
  const pageId = (i: number) => 4 + i * 2;
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${n} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
  pages.forEach((lines, i) => {
    const stream = contentStream(lines);
    objects[pageId(i)] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE_W} ${PDF_PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`;
    objects[pageId(i) + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Latin-1 bytes (the binary comment line uses chars above 0x7f): one byte per char keeps the xref offsets right.
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}

const cache = new Map<string, Uint8Array>();

/** The mock PDF of a document version (cached per document, content revision and page count). */
export function mockPdfFor(documentId: string, docName: string, pageCount: number, revision: number): Uint8Array {
  const key = `${documentId}:${revision}:${pageCount}:${docName}`;
  let pdf = cache.get(key);
  if (!pdf) {
    pdf = buildMockPdf(Array.from({ length: pageCount }, (_, i) => mockPageLines(docName, i + 1, pageCount, revision)));
    cache.set(key, pdf);
  }
  return pdf;
}

/**
 * Parses a single `Range: bytes=a-b` (also `a-` and `-n`) against `size`. Returns null when absent, `'invalid'`
 * when unsatisfiable (416).
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return 'invalid';
  let start: number;
  let end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

/** Phase 8 OCR fixtures (`arabic` / `ocr` in the document name): logical-order text with per-word confidence and direction. */
const OCR_LINES = {
  ara: ['عقد إيجار بين الطرفين', 'تاريخ التوقيع 12 مارس 2026', 'Ref 4471 المبلغ 1200 ريال'],
  eng: ['Master services agreement', 'Signed on 12 March 2026 by both parties', 'Total amount 1200 EUR'],
};
export function mockOcrText(name: string, pageNo: number): PageText | null {
  const lower = name.toLowerCase();
  const ara = lower.includes('arabic');
  if (!ara && !lower.includes('ocr')) return null;
  const lines = ara ? OCR_LINES.ara : OCR_LINES.eng;
  const words: NonNullable<PageText['words']> = [];
  lines.forEach((line, li) => {
    const parts = line.split(' ');
    parts.forEach((t, wi) => {
      const rtl = /[؀-ۿ]/.test(t);
      const w = 0.07 * Math.max(t.length / 4, 0.6);
      words.push({
        t,
        x: ara ? round(0.9 - (wi + 1) * 0.12) : round(0.1 + wi * 0.12),
        y: round(0.2 + li * 0.05),
        w: round(w),
        h: 0.03,
        c: wi === 1 && li === 2 ? 0.52 : round(0.97 - ((wi * 7 + li * 3) % 10) / 100),
        d: rtl ? 'rtl' : 'ltr',
      });
    });
  });
  return { pageNo, text: lines.join('\n'), words, confidence: 0.91, source: 'ocr', truncated: false, dir: ara ? 'rtl' : 'ltr', language: ara ? 'ara+eng' : 'eng' };
}
