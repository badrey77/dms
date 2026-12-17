/**
 * Text model of a page (text layer or OCR): words with normalised boxes, the page text rebuilt from them, lines
 * for the Text view, and find-in-document. The same canonical string is used for the page overlay and the Text
 * view, so "3 of 7" points at the same hit in both.
 */
import type { Box } from './geometry';

/** A word as `GET /documents/{id}/pages/{n}/text` sends it: text plus a normalised box and an optional confidence. */
export interface Word extends Box {
  t: string;
  c?: number;
  /** Direction of the word's script (OCR). Words are in logical order; an rtl line runs right to left across the page. */
  d?: 'ltr' | 'rtl';
}

export interface PageTextInput {
  pageNo: number;
  text: string;
  words: readonly Word[];
}

/** Words of one page joined with single spaces, with each word's character range in that string. */
export interface PageIndex {
  pageNo: number;
  /** Canonical searchable string: words joined by " " (or the raw text when the page has no word boxes). */
  text: string;
  /** `[start, end)` of word i in `text`; empty when the page has no word boxes. */
  spans: Array<[number, number]>;
  /** True when built from word boxes (hits can be drawn on the page). */
  hasBoxes: boolean;
}

export function indexPage(page: PageTextInput): PageIndex {
  const words = page.words.filter((w) => w.t.trim() !== '');
  if (words.length === 0) {
    return { pageNo: page.pageNo, text: page.text.replace(/\s+/g, ' ').trim(), spans: [], hasBoxes: false };
  }
  const spans: Array<[number, number]> = [];
  let text = '';
  for (const w of words) {
    if (text) text += ' ';
    const start = text.length;
    text += w.t.trim();
    spans.push([start, text.length]);
  }
  return { pageNo: page.pageNo, text, spans, hasBoxes: true };
}

/** Lower case, accents stripped, whitespace collapsed: "Révénue  Q4" → "revenue q4". Keeps string length per char. */
export function foldForSearch(s: string): string {
  // NFD + strip combining marks per character so offsets stay aligned with the original string.
  let out = '';
  for (const ch of s) {
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    // Arabic (T8.44): alef forms to bare alef, alef maqsura to ya, teh marbuta to heh (as the server's dms_fold); one char for one char.
    const folded = (base || ch).toLowerCase().replace(/[\u0622\u0623\u0625\u0671]/, '\u0627').replace(/\u0649/, '\u064A').replace(/\u0629/, '\u0647');
    // One output char per input UTF-16 unit keeps indices aligned (rare multi-unit folds are cut to length).
    const want = ch.length;
    out += /\s/.test(folded) ? ' '.repeat(want) : folded.padEnd(want, ' ').slice(0, want);
  }
  return out;
}

export function normalizeQuery(q: string): string {
  return foldForSearch(q.trim()).replace(/\s+/g, ' ');
}

export interface Hit {
  pageNo: number;
  /** `[start, end)` in `PageIndex.text`. */
  start: number;
  end: number;
  /** Indices of the words the hit overlaps (empty for pages without boxes). */
  wordIndices: number[];
}

/** Every case- and accent-insensitive occurrence of `query` on one page, in reading order. */
export function findInPage(index: PageIndex, query: string): Hit[] {
  const q = normalizeQuery(query);
  if (!q) return [];
  const hay = foldForSearch(index.text);
  const hits: Hit[] = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(q, from);
    if (at < 0) break;
    const end = at + q.length;
    const wordIndices: number[] = [];
    index.spans.forEach(([s, e], i) => {
      if (s < end && e > at) wordIndices.push(i);
    });
    hits.push({ pageNo: index.pageNo, start: at, end, wordIndices });
    from = end;
  }
  return hits;
}

/** Hits over the whole document, ordered by page then position. */
export function findInDocument(pages: readonly PageIndex[], query: string): Hit[] {
  return [...pages].sort((a, b) => a.pageNo - b.pageNo).flatMap((p) => findInPage(p, query));
}

/** Index of the first hit at or after `page` (wrapping to 0), for "find from the current page". */
export function firstHitFrom(hits: readonly Hit[], page: number): number {
  const i = hits.findIndex((h) => h.pageNo >= page);
  return i < 0 ? 0 : i;
}

/** `(current + step)` wrapped into `[0, count)`. */
export function stepHit(current: number, step: 1 | -1, count: number): number {
  if (count <= 0) return -1;
  return (((current + step) % count) + count) % count;
}

/** A run of text for rendering: plain, or inside hit `hit` (document-wide index). */
export interface TextRun {
  text: string;
  hit: number | null;
}

/**
 * Splits `text` into runs around `hits` (each with its document-wide index) so the Text view can wrap hits in
 * `<mark>`. Hits must belong to this page and refer to offsets in `text`.
 */
export function splitRuns(text: string, hits: ReadonlyArray<{ start: number; end: number; index: number }>): TextRun[] {
  const runs: TextRun[] = [];
  let pos = 0;
  for (const h of [...hits].sort((a, b) => a.start - b.start)) {
    if (h.start < pos) continue;
    if (h.start > pos) runs.push({ text: text.slice(pos, h.start), hit: null });
    runs.push({ text: text.slice(h.start, h.end), hit: h.index });
    pos = h.end;
  }
  if (pos < text.length) runs.push({ text: text.slice(pos), hit: null });
  return runs;
}

/** A line of the Text view: `[start, end)` in `PageIndex.text` plus the words on it. */
export interface TextLine {
  start: number;
  end: number;
  words: number[];
}

/**

 * Groups words into lines (reading order as sent): a new line starts when a word begins left of the previous
 * word's start (right of it for two rtl words, which run right to left) or its vertical centre leaves the previous word's box.
 * Between words of different directions only the vertical band decides. Pages without boxes are one line per
 * sentence-ish chunk of the raw text (the whole text, here).
 */
export function linesOf(index: PageIndex, words: readonly Word[]): TextLine[] {
  const real = words.filter((w) => w.t.trim() !== '');
  if (!index.hasBoxes || real.length !== index.spans.length) {
    return index.text ? [{ start: 0, end: index.text.length, words: [] }] : [];
  }
  const lines: TextLine[] = [];
  let current: TextLine | null = null;
  let prev: Word | null = null;
  real.forEach((w, i) => {
    const [s, e] = index.spans[i]!;
    const centre = w.y + w.h / 2;
    const backwards = !prev ? false : prev.d === 'rtl' && w.d === 'rtl' ? w.x > prev.x + 1e-6 : prev.d === 'rtl' || w.d === 'rtl' ? false : w.x < prev.x - 1e-6;
    const newLine = !prev || backwards || centre < prev.y || centre > prev.y + prev.h;
    if (newLine || !current) {
      current = { start: s, end: e, words: [i] };
      lines.push(current);
    } else {
      current.end = e;
      current.words.push(i);
    }
    prev = w;
  });
  return lines;
}
