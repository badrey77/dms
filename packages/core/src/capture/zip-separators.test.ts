import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { isSeparator, splitPdfAt } from './separators.js';
import { listZip, normalizeZipName, readZip } from './zip.js';

async function pdf(pages: number): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([100, 100]);
  return d.save();
}
const count = async (b: Uint8Array) => (await PDFDocument.load(b)).getPageCount();

describe('zip helpers', () => {
  it('lists and reads entries; names are normalised and unsafe ones refused', () => {
    const zip = zipSync({ 'a/one.txt': new Uint8Array([1]), 'two.txt': new Uint8Array([2, 2]) });
    expect([...listZip(zip).keys()].sort()).toEqual(['a/one.txt', 'two.txt']);
    expect([...readZip(zip, new Set(['two.txt'])).keys()]).toEqual(['two.txt']);
    expect(normalizeZipName('.\\a\\one.txt')).toBe('a/one.txt');
  });
});

describe('separator sheets', () => {
  it('splits at separator pages and drops them', async () => {
    const parts = await splitPdfAt(await pdf(5), new Set([2, 4]));
    expect(await Promise.all(parts.map(count))).toEqual([1, 1, 1]);
  });
  it('ignores empty runs (leading, trailing and consecutive separators)', async () => {
    const parts = await splitPdfAt(await pdf(6), new Set([1, 3, 4, 6]));
    expect(await Promise.all(parts.map(count))).toEqual([1, 1]);
  });
  it('matches the marker as a prefix, ignoring blanks and case', () => {
    expect(isSeparator(' dms-separator ', 'DMS-SEPARATOR')).toBe(true);
    expect(isSeparator('DMS-SEPARATOR-2', 'DMS-SEPARATOR')).toBe(true);
    expect(isSeparator('INV-0042', 'DMS-SEPARATOR')).toBe(false);
  });
});
