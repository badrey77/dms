import { PDFDocument } from 'pdf-lib';

/**
 * Splits a PDF into the runs of pages between separator pages (T10.21). Separator pages are dropped; empty runs (two
 * separators in a row, a separator first or last) produce no document. Page numbers are 1-based.
 */
export async function splitPdfAt(pdf: Uint8Array, separatorPages: ReadonlySet<number>): Promise<Uint8Array[]> {
  const src = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  const total = src.getPageCount();
  const groups: number[][] = [];
  let current: number[] = [];
  for (let p = 1; p <= total; p++) {
    if (separatorPages.has(p)) {
      if (current.length) groups.push(current);
      current = [];
    } else current.push(p - 1);
  }
  if (current.length) groups.push(current);
  const out: Uint8Array[] = [];
  for (const g of groups) {
    const doc = await PDFDocument.create();
    const pages = await doc.copyPages(src, g);
    for (const page of pages) doc.addPage(page);
    doc.setProducer('dms');
    doc.setCreator('dms');
    out.push(await doc.save({ useObjectStreams: false }));
  }
  return out;
}

/** The text of a barcode matches the separator marker (`DMS-SEPARATOR`, also `DMS-SEPARATOR-2`), ignoring case and blanks. */
export function isSeparator(text: string, marker: string): boolean {
  return text.trim().toUpperCase().startsWith(marker.trim().toUpperCase());
}
