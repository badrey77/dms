import { describe, expect, it } from 'vitest';
import { findInDocument, findInPage, firstHitFrom, foldForSearch, indexPage, linesOf, splitRuns, stepHit, type Word } from './text';

const w = (t: string, x: number, y: number, wd = 0.1, h = 0.02): Word => ({ t, x, y, w: wd, h });

const page1Words = [w('Annual', 0.1, 0.1), w('report', 0.22, 0.1), w('Revenue', 0.1, 0.2), w('grew', 0.22, 0.2), w('révenue', 0.34, 0.2)];
const page1 = indexPage({ pageNo: 1, text: 'Annual report\nRevenue grew révenue', words: page1Words });
const page2 = indexPage({ pageNo: 2, text: 'No revenue here? revenue!', words: [] });

describe('page index', () => {
  it('joins words with single spaces and keeps their spans', () => {
    expect(page1.text).toBe('Annual report Revenue grew révenue');
    expect(page1.spans[2]).toEqual([14, 21]);
    expect(page1.hasBoxes).toBe(true);
    expect(page2).toMatchObject({ text: 'No revenue here? revenue!', spans: [], hasBoxes: false });
  });

  it('folds case and accents without moving offsets', () => {
    expect(foldForSearch('Révénue  Q4')).toBe('revenue  q4');
    expect(foldForSearch('Révénue').length).toBe('Révénue'.length);
  });
});

describe('find', () => {
  it('finds every case/accent-insensitive hit and the words it covers', () => {
    const hits = findInPage(page1, 'REVENUE');
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ pageNo: 1, start: 14, end: 21, wordIndices: [2] });
    expect(hits[1]!.wordIndices).toEqual([4]);
    expect(findInPage(page1, 'report revenue')[0]!.wordIndices).toEqual([1, 2]);
    expect(findInPage(page1, '   ')).toEqual([]);
  });

  it('orders hits by page and steps through them with wrap-around', () => {
    const hits = findInDocument([page2, page1], 'revenue');
    expect(hits.map((h) => h.pageNo)).toEqual([1, 1, 2, 2]);
    expect(firstHitFrom(hits, 2)).toBe(2);
    expect(firstHitFrom(hits, 9)).toBe(0);
    expect(stepHit(3, 1, 4)).toBe(0);
    expect(stepHit(0, -1, 4)).toBe(3);
    expect(stepHit(0, 1, 0)).toBe(-1);
  });

  it('splits text into runs around hits for <mark>', () => {
    const hits = findInPage(page2, 'revenue').map((h, i) => ({ ...h, index: 10 + i }));
    expect(splitRuns(page2.text, hits)).toEqual([
      { text: 'No ', hit: null },
      { text: 'revenue', hit: 10 },
      { text: ' here? ', hit: null },
      { text: 'revenue', hit: 11 },
      { text: '!', hit: null },
    ]);
  });
});

describe('Arabic', () => {
  it('folds alef forms so a query with another alef finds the word', () => {
    const index = indexPage({
      pageNo: 1,
      text: 'عقد إيجار',
      words: [
        { t: 'عقد', x: 0.7, y: 0.1, w: 0.1, h: 0.03, d: 'rtl' },
        { t: 'إيجار', x: 0.5, y: 0.1, w: 0.15, h: 0.03, d: 'rtl' },
      ],
    });
    expect(findInPage(index, 'ايجار')).toHaveLength(1);
  });

  it('keeps right-to-left words on one line and breaks when the next word starts to the right', () => {
    const words: Word[] = [
      { t: 'عقد', x: 0.7, y: 0.1, w: 0.1, h: 0.03, d: 'rtl' },
      { t: 'إيجار', x: 0.5, y: 0.1, w: 0.15, h: 0.03, d: 'rtl' },
      { t: 'تاريخ', x: 0.7, y: 0.2, w: 0.1, h: 0.03, d: 'rtl' },
    ];
    const index = indexPage({ pageNo: 1, text: '', words });
    expect(linesOf(index, words).map((l) => l.words)).toEqual([[0, 1], [2]]);
  });
});

describe('lines', () => {
  it('breaks lines when a word starts left of the previous one or drops below it', () => {
    const lines = linesOf(page1, page1Words);
    expect(lines.map((l) => page1.text.slice(l.start, l.end))).toEqual(['Annual report', 'Revenue grew révenue']);
    expect(lines[1]!.words).toEqual([2, 3, 4]);
  });

  it('falls back to the raw text when there are no boxes', () => {
    expect(linesOf(page2, [])).toEqual([{ start: 0, end: page2.text.length, words: [] }]);
    expect(linesOf(indexPage({ pageNo: 3, text: '', words: [] }), [])).toEqual([]);
  });
});
