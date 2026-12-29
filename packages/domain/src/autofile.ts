/**
 * Auto-filing (Phase 9, T9.20 to T9.22): classification scoring, extraction on OCR word boxes, value normalization.
 * Pure: the worker stages, the review workbench API and the rule test route run the same code.
 *
 * Coordinates are the OCR word coordinates (phase8-interfaces §2): 0..1 of the page, top-left origin, unrotated.
 * Text is matched after the Phase 8 Arabic folding (`foldSearchText`): tashkeel and tatweel removed, alef forms and
 * ya/heh variants folded, Arabic-Indic and Persian digits turned into ASCII. Values keep their original letters.
 */
import { foldSearchText } from './search-query.js';

export interface Word {
  t: string;
  x: number;
  y: number;
  w: number;
  h: number;
  c: number;
  d?: 'rtl' | 'ltr' | undefined;
}
export interface PageWords {
  pageNo: number;
  /** Words joined with " " inside a line and "\n" between lines (as `PageText.text`). */
  text: string;
  words: Word[];
  dir?: 'rtl' | 'ltr' | undefined;
}
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ValueBox extends Box {
  page: number;
}

const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

/** A user supplied regular expression, or null when it is too long, has nested quantifiers or does not compile. */
export function safeRegex(pattern: string, flags = 'iu'): RegExp | null {
  if (pattern.length > 200 || NESTED_QUANTIFIER_RE.test(pattern)) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

/** Arabic presentation forms (U+FB50-FDFF, U+FE70-FEFF, lam-alef ligatures included). */
const PRESENTATION_FORMS_RE = /[\uFB50-\uFDFF\uFE70-\uFEFC]/g;

/**
 * The search folding, plus presentation forms as base letters: text layers stored before the imaging service did
 * this keep them. Not part of `foldSearchText`, which the search index was built with.
 */
export const fold = (s: string): string => foldSearchText(s.replace(PRESENTATION_FORMS_RE, (c) => c.normalize('NFKC').trim()));

const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export function unionBox(page: number, words: readonly Word[]): ValueBox | null {
  if (!words.length) return null;
  const x0 = Math.min(...words.map((w) => w.x));
  const y0 = Math.min(...words.map((w) => w.y));
  const x1 = Math.max(...words.map((w) => w.x + w.w));
  const y1 = Math.max(...words.map((w) => w.y + w.h));
  return { page, x: round4(clamp01(x0)), y: round4(clamp01(y0)), w: round4(clamp01(x1 - x0)), h: round4(clamp01(y1 - y0)) };
}

const mean = (ns: readonly number[]): number => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : 0);

// ---------------------------------------------------------------------------------------------------------------
// Page text with word offsets
// ---------------------------------------------------------------------------------------------------------------

/** A page's folded text and where every word sits in it (so a regex match maps back to word boxes). */
export interface IndexedPage {
  pageNo: number;
  words: Word[];
  /** Folded text, words separated like the original text (" " or "\n"). */
  text: string;
  /** Start offset of every word in `text`. */
  starts: number[];
  dir?: 'rtl' | 'ltr' | undefined;
}

type Dir = 'rtl' | 'ltr';

const LETTER_RE = /\p{L}/u;
/** Letters of the right-to-left scripts (presentation forms included). */
const RTL_SCRIPT_RE = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

/**
 * The direction of a text by its first strong character, as `word_direction` of the OCR service; digits and punctuation
 * are neutral. Needed because born-digital text layers carry no direction.
 */
function strongDir(text: string): Dir | undefined {
  for (const ch of text) if (LETTER_RE.test(ch)) return RTL_SCRIPT_RE.test(ch) ? 'rtl' : 'ltr';
  return undefined;
}

/** The OCR direction of a word, else derived from its text. Neutral words have none (OCR labels them "ltr"). */
function wordDir(w: Word): Dir | undefined {
  const strong = strongDir(w.t);
  return strong && (w.d ?? strong);
}

/** The direction holding most of the letters, or `fallback` on a tie (or with neutral words only). */
function majorityDir(words: readonly Word[], fallback: Dir | undefined): Dir | undefined {
  let balance = 0;
  for (const w of words) {
    const d = wordDir(w);
    if (d) balance += [...w.t].filter((c) => LETTER_RE.test(c)).length * (d === 'rtl' ? 1 : -1);
  }
  return balance > 0 ? 'rtl' : balance < 0 ? 'ltr' : fallback;
}

/**
 * The words of one line in reading order for a base direction. A run of the opposite direction (a Latin company name on
 * an Arabic line) keeps its own order; neutral words follow the base unless they sit inside such a run.
 */
function readingOrder(words: readonly Word[], base: Dir): Word[] {
  const out = [...words].sort((a, b) => (base === 'rtl' ? b.x - a.x : a.x - b.x));
  const opposite = (d: Dir | undefined) => d !== undefined && d !== base;
  for (let i = 0; i < out.length; i++) {
    if (!opposite(wordDir(out[i]!))) continue;
    let end = i;
    for (let j = i + 1; j < out.length; j++) {
      const d = wordDir(out[j]!);
      if (d === base) break;
      if (opposite(d)) end = j;
    }
    out.splice(i, end - i + 1, ...out.slice(i, end + 1).reverse());
    i = end;
  }
  return out;
}

export function indexPage(p: PageWords): IndexedPage {
  let pos = 0;
  let out = '';
  const starts: number[] = [];
  for (const [i, w] of p.words.entries()) {
    const at = p.text.indexOf(w.t, pos);
    const sep = i === 0 ? '' : at >= pos && p.text.slice(pos, at).includes('\n') ? '\n' : ' ';
    if (at >= 0) pos = at + w.t.length;
    out += sep;
    starts.push(out.length);
    out += fold(w.t);
  }
  return { pageNo: p.pageNo, words: p.words, text: out, starts, dir: p.dir ?? majorityDir(p.words, undefined) };
}

/** The words whose text overlaps [start, end) of the indexed text. */
export function wordsInRange(p: IndexedPage, start: number, end: number): Word[] {
  const out: Word[] = [];
  for (const [i, w] of p.words.entries()) {
    const s = p.starts[i]!;
    const e = s + fold(w.t).length;
    if (e > start && s < end) out.push(w);
  }
  return out;
}

/** Original text of words in logical order (a space between words). */
export const joinWords = (words: readonly Word[]): string => words.map((w) => w.t).join(' ');

// ---------------------------------------------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------------------------------------------

export interface KeywordRuleDef {
  pattern: string;
  kind?: 'keyword' | 'regex' | undefined;
  weight?: number | undefined;
  pages?: number[] | undefined;
}
export interface SourceRuleDef {
  folderId?: string | undefined;
  origin?: string | undefined;
  confidence?: number | undefined;
}
export interface BarcodeRuleDef {
  pattern: string;
  confidence?: number | undefined;
}
export interface ClassificationRulesDef {
  threshold?: number | undefined;
  target?: number | undefined;
  keywords?: KeywordRuleDef[] | undefined;
  sources?: SourceRuleDef[] | undefined;
  barcodes?: BarcodeRuleDef[] | undefined;
}

export interface ClassifyEvidence {
  pages: IndexedPage[];
  folderId: string | null;
  origin: string | null;
  barcodes: string[];
}

export interface RuleMatch {
  kind: 'keyword' | 'regex' | 'source' | 'barcode';
  rule: string;
  weight: number;
  page?: number | undefined;
}
export interface ClassifyScore {
  confidence: number;
  threshold: number;
  matches: RuleMatch[];
}

export const DEFAULT_THRESHOLD = 0.8;

/**
 * Confidence of one template: evidence of three kinds combine as 1 - (1 - source)(1 - barcode)(1 - keywords).
 * Keywords: matched weight / target (default 60% of the total weight), capped at 1.
 */
export function scoreTemplate(rules: ClassificationRulesDef, ev: ClassifyEvidence): ClassifyScore {
  const matches: RuleMatch[] = [];
  const threshold = rules.threshold ?? DEFAULT_THRESHOLD;

  let source = 0;
  for (const s of rules.sources ?? []) {
    if ((s.folderId !== undefined && s.folderId !== ev.folderId) || (s.origin !== undefined && s.origin !== ev.origin)) continue;
    const c = s.confidence ?? 0.9;
    source = Math.max(source, c);
    matches.push({ kind: 'source', rule: s.folderId ? `folder:${s.folderId}` : `origin:${s.origin}`, weight: c });
  }

  let barcode = 0;
  for (const b of rules.barcodes ?? []) {
    const re = safeRegex(b.pattern, 'u');
    if (!re) continue;
    const code = ev.barcodes.find((v) => re.test(v));
    if (code === undefined) continue;
    const c = b.confidence ?? 0.95;
    barcode = Math.max(barcode, c);
    matches.push({ kind: 'barcode', rule: b.pattern, weight: c });
  }

  const keywords = rules.keywords ?? [];
  const total = keywords.reduce((a, k) => a + (k.weight ?? 1), 0);
  let matched = 0;
  for (const k of keywords) {
    const weight = k.weight ?? 1;
    const kind = k.kind ?? 'keyword';
    const re = kind === 'regex' ? safeRegex(k.pattern, 'iu') : keywordRegex(k.pattern);
    if (!re) continue;
    const page = ev.pages.find((p) => (!k.pages?.length || k.pages.includes(p.pageNo)) && re.test(p.text));
    if (!page) continue;
    matched += weight;
    matches.push({ kind, rule: k.pattern, weight, page: page.pageNo });
  }
  const target = rules.target ?? total * 0.6;
  const kw = target > 0 ? Math.min(1, matched / target) : 0;

  const confidence = 1 - (1 - source) * (1 - barcode) * (1 - kw);
  return { confidence: round4(confidence), threshold, matches };
}

const ARABIC_ARTICLE = '\u0627\u0644';

/**
 * The start of a keyword with the particles Arabic writes attached to a word: wa or fa, then bi, li or ka, then the
 * article ("li" + "al" is written as two lams). A keyword typed with the article needs it in the text too.
 */
function arabicPrefixed(word: string): string {
  if (!/^\p{Script=Arabic}/u.test(word)) return word;
  if (word.startsWith(ARABIC_ARTICLE) && word.length > 2) return `[وف]?(?:[بك]?ال|لل)${word.slice(2)}`;
  return `[وف]?(?:لل|[بلك]?(?:ال)?)${word}`;
}

/**
 * A keyword or phrase: folded, case insensitive, not inside a longer word and whitespace tolerant. An Arabic keyword
 * also matches with attached particles at its start.
 */
function keywordRegex(keyword: string): RegExp | null {
  const words = fold(keyword).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const body = words
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .map((w, i) => (i === 0 ? arabicPrefixed(w) : w))
    .join('\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu');
}

// ---------------------------------------------------------------------------------------------------------------
// Value parsing
// ---------------------------------------------------------------------------------------------------------------

const ARABIC_DECIMAL = /٫/g;
const ARABIC_THOUSANDS = /٬/g;

const CURRENCY_TOKENS: [RegExp, string][] = [
  [/€|\bEUR\b/i, 'EUR'],
  [/\$|\bUSD\b/i, 'USD'],
  [/£|\bGBP\b/i, 'GBP'],
  [/\bMAD\b|\bDH\b|درهم|د\.م/i, 'MAD'],
  [/\bCHF\b/i, 'CHF'],
];

export function detectCurrency(s: string): string | null {
  for (const [re, code] of CURRENCY_TOKENS) if (re.test(s)) return code;
  return null;
}

/** "1 234,56" / "1.234,56" / "1,234.56" / "1234.56" / "١٬٢٣٤٫٥٦" -> 1234.56; null when it is not an amount. */
export function parseAmount(raw: string): number | null {
  let s = fold(raw.replace(ARABIC_DECIMAL, '.').replace(ARABIC_THOUSANDS, ','))
    .replace(/[\u00A0\u2009\u202F\s]/g, '')
    .replace(/[^\d.,'\-+]/g, '')
    .replace(/'/g, '');
  if (!/\d/.test(s)) return null;
  let sign = 1;
  if (s.startsWith('-')) sign = -1;
  s = s.replace(/[+-]/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let decimalAt = -1;
  if (lastDot >= 0 && lastComma >= 0) decimalAt = Math.max(lastDot, lastComma);
  else {
    const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : '';
    if (sep) {
      const parts = s.split(sep);
      const frac = parts[parts.length - 1]!;
      // One separator followed by exactly 3 digits is a thousands separator ("1,234"); repeated separators too.
      if (parts.length > 2 || frac.length === 3) decimalAt = -1;
      else decimalAt = s.lastIndexOf(sep);
    }
  }
  const digits = decimalAt >= 0 ? s.slice(0, decimalAt).replace(/[.,]/g, '') + '.' + s.slice(decimalAt + 1).replace(/[.,]/g, '') : s.replace(/[.,]/g, '');
  const n = Number(digits);
  return Number.isFinite(n) ? sign * n : null;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, janvier: 1, janv: 1,
  feb: 2, february: 2, fevrier: 2, 'février': 2, fev: 2, 'fév': 2, févr: 2, fevr: 2,
  mar: 3, march: 3, mars: 3,
  apr: 4, april: 4, avril: 4, avr: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juin: 6,
  jul: 7, july: 7, juillet: 7, juil: 7,
  aug: 8, august: 8, aout: 8, 'août': 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, december: 12, decembre: 12, 'décembre': 12, 'déc': 12,
};

function ymd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const fullYear = (y: number, len: number): number => (len <= 2 ? 2000 + y : y);

/** A date in the text, as `YYYY-MM-DD`. Numeric forms follow `order` ("dmy" by default); a 4-digit year first means ymd. */
export function parseDate(raw: string, order: 'dmy' | 'mdy' | 'ymd' = 'dmy'): string | null {
  const s = fold(raw).trim();
  let m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})(?!\d)/.exec(s);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const y = fullYear(Number(m[3]), m[3]!.length);
    return order === 'mdy' ? ymd(y, a, b) : ymd(y, b, a);
  }
  m = /(\d{1,2})(?:st|nd|rd|th|er)?\s+([\p{L}]+)\.?,?\s+(\d{4}|\d{2})(?!\d)/iu.exec(s);
  if (m) {
    const mo = MONTHS[m[2]!.toLowerCase()];
    return mo ? ymd(fullYear(Number(m[3]), m[3]!.length), mo, Number(m[1])) : null;
  }
  m = /([\p{L}]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/iu.exec(s);
  if (m) {
    const mo = MONTHS[m[1]!.toLowerCase()];
    return mo ? ymd(Number(m[3]), mo, Number(m[2])) : null;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------------------------

/**
 * `right` and `rightOrBelow` mean "after the label in reading order" (left of an Arabic label); `leftOf` and `rightOf`
 * are physical sides whatever the direction.
 */
export type AnchorPosition = 'right' | 'below' | 'rightOrBelow' | 'leftOf' | 'rightOf';
export interface AnchorHintDef {
  text: string;
  regex?: boolean | undefined;
  page?: number | undefined;
  position?: AnchorPosition | undefined;
  maxWords?: number | undefined;
}
export interface FieldHintsDef {
  manifestKey?: string | undefined;
  barcode?: { pattern?: string | undefined; group?: number | undefined } | undefined;
  anchor?: AnchorHintDef | undefined;
  zone?: { page?: number | undefined; x: number; y: number; w: number; h: number } | undefined;
  regex?: { pattern: string; group?: number | undefined; page?: number | undefined } | undefined;
  confidence?: number | undefined;
}

export interface RawExtraction {
  raw: string;
  confidence: number;
  bbox: ValueBox | null;
  source: 'extraction' | 'manifest';
}

export interface ExtractEvidence {
  pages: IndexedPage[];
  manifest: Record<string, unknown>;
  barcodes: string[];
}

/** Words of the page grouped by line, top to bottom (the words of a line are in no particular order). */
function lines(p: IndexedPage): Word[][] {
  const ws = [...p.words].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
  const out: Word[][] = [];
  for (const w of ws) {
    const line = out.find((l) => {
      const cy = mean(l.map((x) => x.y + x.h / 2));
      const h = mean(l.map((x) => x.h));
      return Math.abs(w.y + w.h / 2 - cy) <= Math.max(h, w.h) * 0.6;
    });
    if (line) line.push(w);
    else out.push([w]);
  }
  return out;
}

const lineDir = (line: readonly Word[], p: IndexedPage): Dir => majorityDir(line, p.dir) ?? 'ltr';

/** A word for label matching: folded, without the colons around it (in visual order the colon can come first). */
const labelWord = (t: string): string => fold(t).toLowerCase().replace(/^[:：]+|[:：]+$/gu, '');
const isColon = (w: Word): boolean => /^[:：]+$/u.test(w.t);

/** The first anchor: the label's words in sequence on one line. Returns the label words. */
function findAnchor(p: IndexedPage, hint: AnchorHintDef): Word[] | null {
  const re = hint.regex ? safeRegex(hint.text, 'iu') : null;
  if (hint.regex) {
    if (!re) return null;
    const m = re.exec(p.text);
    if (!m) return null;
    const ws = wordsInRange(p, m.index, m.index + Math.max(1, m[0].length));
    return ws.length ? ws : null;
  }
  const label = hint.text.trim().split(/\s+/).map(labelWord).filter(Boolean);
  if (!label.length) return null;
  const dir = strongDir(hint.text);
  for (const line of lines(p)) {
    // The label's own direction decides: a line with a long value of the other script must not reverse it.
    const ordered = readingOrder(line.filter((w) => !isColon(w)), dir ?? lineDir(line, p));
    for (let i = 0; i + label.length <= ordered.length; i++) {
      if (label.every((l, j) => labelWord(ordered[i + j]!.t) === l)) return ordered.slice(i, i + label.length);
    }
  }
  return null;
}

/** Words that make up the value next to an anchor. */
function wordsNextTo(p: IndexedPage, anchor: Word[], position: AnchorPosition, maxWords: number): Word[] {
  const dir = majorityDir(anchor, p.dir) ?? 'ltr';
  const after = dir === 'rtl' ? 'left' : 'right';
  const a = unionBox(p.pageNo, anchor)!;
  const h = mean(anchor.map((w) => w.h));
  const cy = a.y + a.h / 2;
  /** Words going towards `side` until `maxWords` or a wide gap (the next column), then put in reading order. */
  const take = (cands: Word[], side: 'left' | 'right'): Word[] => {
    const out: Word[] = [];
    let prev: Word | undefined;
    for (const w of [...cands].sort((m, n) => (side === 'left' ? n.x - m.x : m.x - n.x))) {
      if (out.length >= maxWords) break;
      if (prev) {
        const gap = side === 'left' ? prev.x - (w.x + w.w) : w.x - (prev.x + prev.w);
        if (gap > h * 3) break;
      }
      out.push(w);
      prev = w;
    }
    return readingOrder(out, dir);
  };
  const usable = (w: Word) => !anchor.includes(w) && !isColon(w);
  const sameLine = (w: Word) => Math.abs(w.y + w.h / 2 - cy) <= Math.max(h, w.h) * 0.6 && usable(w);
  if (position !== 'below') {
    const side = position === 'leftOf' ? 'left' : position === 'rightOf' ? 'right' : after;
    const beside = p.words.filter(sameLine).filter((w) => (side === 'left' ? w.x + w.w <= a.x + 0.005 : w.x >= a.x + a.w - 0.005));
    const got = take(beside, side);
    if (got.length || position !== 'rightOrBelow') return got;
  }
  // The window under the label extends the way the text reads.
  const [from, to] = after === 'left' ? [a.x - 0.35, a.x + a.w + 0.02] : [a.x - 0.02, a.x + a.w + 0.35];
  const below = p.words.filter((w) => usable(w) && w.y + w.h / 2 > a.y + a.h && w.y + w.h / 2 < a.y + a.h + h * 3.2 && w.x + w.w >= from && w.x <= to);
  if (!below.length) return [];
  const firstY = Math.min(...below.map((w) => w.y + w.h / 2));
  return take(
    below.filter((w) => Math.abs(w.y + w.h / 2 - firstY) <= Math.max(h, w.h) * 0.6),
    after,
  );
}

function inZone(w: Word, z: Box): boolean {
  const cx = w.x + w.w / 2;
  const cy = w.y + w.h / 2;
  return cx >= z.x && cx <= z.x + z.w && cy >= z.y && cy <= z.y + z.h;
}

/** Words inside a box (centre inside), in reading order. */
export function wordsInBox(p: IndexedPage, z: Box): Word[] {
  const ws = p.words.filter((w) => inZone(w, z));
  const out: Word[] = [];
  for (const line of lines({ ...p, words: ws })) out.push(...readingOrder(line, lineDir(line, p)));
  return out;
}

/**
 * Click-to-capture on a point: the phrase under it, in reading order. The word hit (the smallest one containing the
 * point, with a small tolerance) grows along its line to neighbours separated by an ordinary space (at most 1.5
 * average character widths), so "Acme SA" or "3 400,00" come whole. A label (any word ending with ":", or one of the
 * labels, typically the words of the field's anchor such as "Vendor") is never taken next to the hit word, and a click on
 * a label takes only the label. Empty when no word is there.
 */
export function phraseAt(p: IndexedPage, at: { x: number; y: number }, labels: readonly string[] = []): Word[] {
  const tol = 0.004;
  const hit = p.words
    .filter((w) => at.x >= w.x - tol && at.x <= w.x + w.w + tol && at.y >= w.y - tol && at.y <= w.y + w.h + tol)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  if (!hit) return [];
  const stop = new Set(labels.map(labelWord).filter(Boolean));
  const isLabel = (w: Word) => /[:：]$/u.test(w.t) || (wordDir(w) === 'rtl' && /^[:：]/u.test(w.t)) || stop.has(labelWord(w.t));
  if (isLabel(hit)) return [hit];
  const line = (lines(p).find((l) => l.includes(hit)) ?? [hit]).sort((a, b) => a.x - b.x);
  const charW = (w: Word) => w.w / Math.max(1, [...w.t].length);
  const near = (a: Word, b: Word) => b.x - (a.x + a.w) <= 1.5 * Math.max(charW(a), charW(b));
  let i = line.indexOf(hit);
  let j = i;
  while (i > 0 && !isLabel(line[i - 1]!) && near(line[i - 1]!, line[i]!)) i -= 1;
  while (j < line.length - 1 && !isLabel(line[j + 1]!) && near(line[j]!, line[j + 1]!)) j += 1;
  return readingOrder(line.slice(i, j + 1), lineDir(line, p));
}

/** Text and confidence of the regex group in a set of words (the text of the words, folded). */
function regexOnWords(p: IndexedPage, words: Word[], re: RegExp, group: number): { text: string; words: Word[] } | null {
  const idx = indexPage({ pageNo: p.pageNo, words, text: joinWords(words), dir: p.dir });
  const m = re.exec(idx.text);
  if (!m) return null;
  const g = m[group] ?? m[0];
  if (g === undefined || g === '') return null;
  const off = m.index + (m[0].indexOf(g) < 0 ? 0 : m[0].indexOf(g));
  const hit = wordsInRange(idx, off, off + g.length);
  return { text: g, words: hit.length ? hit : words };
}

/**
 * One field: manifest -> barcode -> anchor -> zone -> regex over page text. The first strategy with a value wins.
 * Confidence = mean OCR confidence of the words read x the rule confidence.
 */
export function extractField(hints: FieldHintsDef, ev: ExtractEvidence): RawExtraction | null {
  const ruleConf = hints.confidence ?? 1;
  if (hints.manifestKey !== undefined) {
    const v = ev.manifest[hints.manifestKey];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      return { raw: String(v).trim(), confidence: 1, bbox: null, source: 'manifest' };
    }
  }
  if (hints.barcode) {
    const re = hints.barcode.pattern ? safeRegex(hints.barcode.pattern, 'u') : null;
    for (const code of ev.barcodes) {
      if (hints.barcode.pattern && !re) break;
      const m = re ? re.exec(code) : null;
      const val = re ? (m ? (m[hints.barcode.group ?? 0] ?? m[0]) : null) : code;
      if (val) return { raw: val, confidence: ruleConf, bbox: null, source: 'extraction' };
    }
  }
  const rx = hints.regex ? safeRegex(hints.regex.pattern, 'iu') : null;
  if (hints.regex && !rx) return null;
  const group = hints.regex?.group ?? 1;

  const scoped = (words: Word[], page: IndexedPage): RawExtraction | null => {
    if (!words.length) return null;
    let text = joinWords(words);
    let used = words;
    if (rx) {
      const hit = regexOnWords(page, words, rx, group);
      if (!hit) return null;
      used = hit.words;
      text = joinWords(used);
      // The matched group is folded text; keep the original letters when it covers whole words.
      if (fold(text).replace(/\s+/g, ' ').trim() !== hit.text.replace(/\s+/g, ' ').trim()) text = hit.text;
    }
    return { raw: text.trim(), confidence: round4(mean(used.map((w) => w.c)) * ruleConf), bbox: unionBox(page.pageNo, used), source: 'extraction' };
  };

  if (hints.anchor) {
    const pages = hints.anchor.page ? ev.pages.filter((p) => p.pageNo === hints.anchor!.page) : ev.pages;
    for (const p of pages) {
      const a = findAnchor(p, hints.anchor);
      if (!a) continue;
      const r = scoped(wordsNextTo(p, a, hints.anchor.position ?? 'rightOrBelow', hints.anchor.maxWords ?? 6), p);
      if (r) return r;
    }
  }
  if (hints.zone) {
    const p = ev.pages.find((x) => x.pageNo === (hints.zone!.page ?? 1));
    if (p) {
      const r = scoped(wordsInBox(p, hints.zone), p);
      if (r) return r;
    }
  }
  if (rx) {
    const pages = hints.regex!.page ? ev.pages.filter((p) => p.pageNo === hints.regex!.page) : ev.pages;
    for (const p of pages) {
      const m = rx.exec(p.text);
      if (!m) continue;
      const g = m[group] ?? m[0];
      if (!g) continue;
      const off = m.index + Math.max(0, m[0].indexOf(g));
      const hit = wordsInRange(p, off, off + g.length);
      const covered = hit.length ? hit : [];
      const whole = covered.length > 0 && fold(joinWords(covered)).replace(/\s+/g, ' ').trim() === g.replace(/\s+/g, ' ').trim();
      return {
        raw: whole ? joinWords(covered) : g.trim(),
        confidence: round4(mean(covered.map((w) => w.c)) * ruleConf),
        bbox: unionBox(p.pageNo, covered),
        source: 'extraction',
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Typing raw text for a template field
// ---------------------------------------------------------------------------------------------------------------

export interface TypedField {
  key: string;
  label: string;
  type: string;
  multi?: boolean;
  validation?: { currency?: string | undefined; options?: { value: string; label: string }[] | undefined } | undefined;
}

export type TypedResult = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/**
 * Raw page text -> the value of a field's type, before the Phase 4 validator checks ranges and patterns:
 * dates to ISO, amounts to numbers with locale separators (Arabic-Indic digits included), money with a currency,
 * enums by value or label, booleans (yes/no, oui/non, نعم/لا), text trimmed.
 */
export function typeRawValue(f: TypedField, raw: string, opts: { dateOrder?: 'dmy' | 'mdy' | 'ymd'; currency?: string | undefined } = {}): TypedResult {
  const s = raw.trim();
  const bad = (what: string): TypedResult => ({ ok: false, code: 'type', message: `${f.label}: "${s}" is not ${what}` });
  switch (f.type) {
    case 'date': {
      const d = parseDate(s, opts.dateOrder ?? 'dmy');
      return d ? { ok: true, value: d } : bad('a date');
    }
    case 'datetime': {
      const d = parseDate(s, opts.dateOrder ?? 'dmy');
      return d ? { ok: true, value: `${d}T00:00:00.000Z` } : bad('a date');
    }
    case 'number': {
      const n = parseAmount(s);
      return n === null ? bad('a number') : { ok: true, value: n };
    }
    case 'money': {
      const n = parseAmount(s);
      if (n === null) return bad('an amount');
      const currency = f.validation?.currency ?? opts.currency ?? detectCurrency(s);
      if (!currency) return { ok: false, code: 'currency', message: `${f.label}: no currency found` };
      return { ok: true, value: { amount: n, currency } };
    }
    case 'boolean': {
      const v = fold(s).toLowerCase();
      if (['yes', 'true', 'oui', 'y', 'o', 'x', 'نعم'].includes(v)) return { ok: true, value: true };
      if (['no', 'false', 'non', 'n', 'لا'].includes(v)) return { ok: true, value: false };
      return bad('yes or no');
    }
    case 'enum': {
      const v = fold(s).toLowerCase();
      const o = (f.validation?.options ?? []).find((x) => fold(x.value).toLowerCase() === v || fold(x.label).toLowerCase() === v);
      return o ? { ok: true, value: o.value } : { ok: false, code: 'option', message: `${f.label}: "${s}" is not one of its options` };
    }
    default:
      return { ok: true, value: s };
  }
}
