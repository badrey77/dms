/**
 * Search query language (T5.03, backend-core §2 2.5, phase5-interfaces §1): free text, `"phrases"`, `field:value`,
 * ranges `[a TO b]` / `{a TO b}`, comparisons `field:>=x`, fuzzy `word~`, prefix `word*`, AND (implicit), OR,
 * NOT / `-`, parentheses. Pure: the web app parses and formats with the same code the server runs.
 */

export type SearchNode =
  | { type: 'and'; children: SearchNode[] }
  | { type: 'or'; children: SearchNode[] }
  | { type: 'not'; child: SearchNode }
  | { type: 'term'; field: string | null; value: string; fuzzy?: true; prefix?: true }
  | { type: 'phrase'; field: string | null; value: string }
  | { type: 'range'; field: string; from: string | null; to: string | null; fromInclusive: boolean; toInclusive: boolean };

export interface SearchQueryError {
  message: string;
  /** 0-based character offset in the query. */
  offset: number;
}

export type ParseResult = { ok: true; ast: SearchNode | null } | { ok: false; error: SearchQueryError };

export const SEARCH_QUERY_LIMITS = { maxLength: 1000, maxTerms: 50, maxDepth: 10 } as const;

type Tok =
  | { k: 'word'; v: string; at: number; quoted: false }
  | { k: 'phrase'; v: string; at: number }
  | { k: 'lparen' | 'rparen' | 'lbracket' | 'rbracket' | 'lbrace' | 'rbrace' | 'colon' | 'minus'; at: number }
  | { k: 'cmp'; v: '>' | '>=' | '<' | '<='; at: number }
  | { k: 'eof'; at: number };

class QueryError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(message);
  }
}

const SPECIAL = new Set(['(', ')', '[', ']', '{', '}', '"', ':']);
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

function tokenize(q: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    const at = i;
    const single: Record<string, Tok['k']> = { '(': 'lparen', ')': 'rparen', '[': 'lbracket', ']': 'rbracket', '{': 'lbrace', '}': 'rbrace', ':': 'colon' };
    if (single[c]) {
      out.push({ k: single[c], at } as Tok);
      i += 1;
      continue;
    }
    if (c === '"') {
      let v = '';
      i += 1;
      let closed = false;
      while (i < q.length) {
        const d = q[i]!;
        if (d === '\\' && i + 1 < q.length) {
          v += q[i + 1];
          i += 2;
          continue;
        }
        if (d === '"') {
          closed = true;
          i += 1;
          break;
        }
        v += d;
        i += 1;
      }
      if (!closed) throw new QueryError('Unterminated phrase: add the closing "', at);
      out.push({ k: 'phrase', v, at });
      continue;
    }
    // A comparison directly after a colon: field:>=x
    if ((c === '>' || c === '<') && out.at(-1)?.k === 'colon') {
      const op = q[i + 1] === '=' ? (`${c}=` as '>=' | '<=') : (c as '>' | '<');
      out.push({ k: 'cmp', v: op, at });
      i += op.length;
      continue;
    }
    // A leading '-' negates the next unit (when followed by something), else it is part of a word.
    if (c === '-' && i + 1 < q.length && !/\s/.test(q[i + 1]!) && (out.length === 0 || isBoundary(q[i - 1]))) {
      out.push({ k: 'minus', at });
      i += 1;
      continue;
    }
    let v = '';
    while (i < q.length) {
      const d = q[i]!;
      if (/\s/.test(d) || SPECIAL.has(d)) break;
      if (d === '\\' && i + 1 < q.length) {
        v += q[i + 1];
        i += 2;
        continue;
      }
      v += d;
      i += 1;
    }
    out.push({ k: 'word', v, at, quoted: false });
  }
  out.push({ k: 'eof', at: q.length });
  return out;
}

function isBoundary(prev: string | undefined): boolean {
  return prev === undefined || /\s/.test(prev) || prev === '(';
}

class Parser {
  #i = 0;
  #terms = 0;
  constructor(private readonly toks: Tok[]) {}

  private peek(o = 0): Tok {
    return this.toks[Math.min(this.#i + o, this.toks.length - 1)]!;
  }
  private next(): Tok {
    return this.toks[this.#i++]!;
  }
  private isOp(t: Tok, op: string): boolean {
    return t.k === 'word' && t.v === op;
  }

  parse(): SearchNode | null {
    if (this.peek().k === 'eof') return null;
    const n = this.or(0);
    const t = this.peek();
    if (t.k !== 'eof') throw new QueryError(t.k === 'rparen' ? 'Unbalanced ")"' : 'Unexpected input', t.at);
    return n;
  }

  private or(depth: number): SearchNode {
    const children = [this.and(depth)];
    while (this.isOp(this.peek(), 'OR')) {
      const op = this.next();
      if (this.atEnd()) throw new QueryError('OR needs something after it', op.at);
      children.push(this.and(depth));
    }
    return children.length === 1 ? children[0]! : { type: 'or', children };
  }

  private atEnd(): boolean {
    const t = this.peek();
    return t.k === 'eof' || t.k === 'rparen';
  }

  private and(depth: number): SearchNode {
    const children = [this.unary(depth)];
    for (;;) {
      const t = this.peek();
      if (t.k === 'eof' || t.k === 'rparen' || this.isOp(t, 'OR')) break;
      if (this.isOp(t, 'AND')) {
        this.next();
        if (this.atEnd() || this.isOp(this.peek(), 'OR')) throw new QueryError('AND needs something after it', t.at);
      }
      children.push(this.unary(depth));
    }
    return children.length === 1 ? children[0]! : { type: 'and', children };
  }

  private unary(depth: number): SearchNode {
    const t = this.peek();
    if (t.k === 'minus' || this.isOp(t, 'NOT')) {
      this.next();
      if (this.atEnd()) throw new QueryError('NOT needs something after it', t.at);
      return { type: 'not', child: this.unary(depth) };
    }
    return this.primary(depth);
  }

  private primary(depth: number): SearchNode {
    const t = this.peek();
    if (t.k === 'lparen') {
      if (depth + 1 > SEARCH_QUERY_LIMITS.maxDepth) throw new QueryError('Too many nested parentheses', t.at);
      this.next();
      if (this.peek().k === 'rparen') throw new QueryError('Empty parentheses', t.at);
      const n = this.or(depth + 1);
      const close = this.next();
      if (close.k !== 'rparen') throw new QueryError('Missing ")"', t.at);
      return n;
    }
    if (t.k === 'word' && this.peek(1).k === 'colon') {
      if (!FIELD_RE.test(t.v)) throw new QueryError(`"${t.v}" is not a field name`, t.at);
      this.next();
      const colon = this.next();
      return this.value(t.v.toLowerCase(), colon.at);
    }
    return this.value(null, t.at);
  }

  private count(at: number): void {
    this.#terms += 1;
    if (this.#terms > SEARCH_QUERY_LIMITS.maxTerms) throw new QueryError(`At most ${SEARCH_QUERY_LIMITS.maxTerms} terms`, at);
  }

  private value(field: string | null, at: number): SearchNode {
    const t = this.next();
    if (t.k === 'phrase') {
      this.count(t.at);
      return { type: 'phrase', field, value: t.v };
    }
    if (t.k === 'lbracket' || t.k === 'lbrace') {
      if (!field) throw new QueryError('A range needs a field, e.g. amount:[100 TO 500]', t.at);
      this.count(t.at);
      const from = this.bound();
      const to = this.peek();
      if (!this.isOp(to, 'TO')) throw new QueryError('Expected TO in the range', to.at);
      this.next();
      const upper = this.bound();
      const close = this.next();
      if (close.k !== 'rbracket' && close.k !== 'rbrace') throw new QueryError('Missing "]" or "}" to close the range', close.at);
      if (from === null && upper === null) throw new QueryError('A range needs at least one bound', t.at);
      return { type: 'range', field, from, to: upper, fromInclusive: from !== null && t.k === 'lbracket', toInclusive: upper !== null && close.k === 'rbracket' };
    }
    if (t.k === 'cmp') {
      const v = this.next();
      if (v.k !== 'word' && v.k !== 'phrase') throw new QueryError(`Expected a value after ${t.v}`, t.at);
      this.count(t.at);
      const f = field!;
      if (t.v === '>' || t.v === '>=') return { type: 'range', field: f, from: v.v, to: null, fromInclusive: t.v === '>=', toInclusive: false };
      return { type: 'range', field: f, from: null, to: v.v, fromInclusive: false, toInclusive: t.v === '<=' };
    }
    if (t.k === 'word') {
      if (field === null && (t.v === 'AND' || t.v === 'OR' || t.v === 'TO')) throw new QueryError(`${t.v} needs something before it`, t.at);
      this.count(t.at);
      // `amount>1000` (no colon) is a comparison too (ui.md §3.3 chips).
      const cmp = field === null ? /^([A-Za-z][A-Za-z0-9_]*)(>=|<=|>|<)(.+)$/.exec(t.v) : null;
      if (cmp) {
        const [, f, op, x] = cmp as unknown as [string, string, string, string];
        const name = f.toLowerCase();
        if (op[0] === '>') return { type: 'range', field: name, from: x, to: null, fromInclusive: op === '>=', toInclusive: false };
        return { type: 'range', field: name, from: null, to: x, fromInclusive: false, toInclusive: op === '<=' };
      }
      let v = t.v;
      let fuzzy = false;
      let prefix = false;
      if (v.length > 1 && v.endsWith('~')) {
        fuzzy = true;
        v = v.slice(0, -1);
      } else if (v.length > 1 && v.endsWith('*')) {
        prefix = true;
        v = v.slice(0, -1);
      }
      if (!v || v === '*' || v === '~') throw new QueryError('Empty term', t.at);
      return { type: 'term', field, value: v, ...(fuzzy ? { fuzzy: true as const } : {}), ...(prefix ? { prefix: true as const } : {}) };
    }
    if (t.k === 'eof' || t.k === 'rparen') throw new QueryError(field ? `Missing a value after "${field}:"` : 'Unexpected end of query', field ? at : t.at);
    throw new QueryError('Unexpected character', t.at);
  }

  private bound(): string | null {
    const t = this.next();
    if (t.k === 'phrase') return t.v;
    if (t.k === 'word' && t.v !== 'TO') return t.v === '*' ? null : t.v;
    throw new QueryError('Expected a range bound', t.at);
  }
}

/** Parse a query string. Never throws: errors carry a message and the character offset. */
export function parseSearchQuery(q: string): ParseResult {
  if (q.length > SEARCH_QUERY_LIMITS.maxLength) return { ok: false, error: { message: `The query is longer than ${SEARCH_QUERY_LIMITS.maxLength} characters`, offset: SEARCH_QUERY_LIMITS.maxLength } };
  try {
    return { ok: true, ast: new Parser(tokenize(q)).parse() };
  } catch (e) {
    if (e instanceof QueryError) return { ok: false, error: { message: e.message, offset: e.offset } };
    throw e;
  }
}

const NEEDS_QUOTES = /[\s()[\]{}":\\]|^-|^(AND|OR|NOT|TO)$|[~*]$|^[A-Za-z][A-Za-z0-9_]*[<>]|^[<>=]/;

function quote(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function word(v: string): string {
  return NEEDS_QUOTES.test(v) || v === '' ? quote(v) : v;
}

function bound(v: string | null): string {
  return v === null ? '*' : word(v);
}

/** Canonical text of an AST; `parseSearchQuery(formatSearchQuery(ast))` gives the same AST. */
export function formatSearchQuery(ast: SearchNode | null): string {
  if (!ast) return '';
  const fmt = (n: SearchNode, parentPrec: number): string => {
    switch (n.type) {
      case 'or': {
        const s = n.children.map((c) => fmt(c, 1)).join(' OR ');
        return parentPrec > 1 ? `(${s})` : s;
      }
      case 'and': {
        const s = n.children.map((c) => fmt(c, 2)).join(' ');
        return parentPrec > 2 ? `(${s})` : s;
      }
      case 'not':
        return `NOT ${fmt(n.child, 3)}`;
      case 'term': {
        const f = n.field ? `${n.field}:` : '';
        if (n.fuzzy || n.prefix) {
          // A fuzzy/prefix word cannot be quoted; escape what the tokenizer would split on.
          const v = n.value.replace(/[\s()[\]{}":\\]/g, (c) => `\\${c}`);
          return `${f}${/^-/.test(v) || /^(AND|OR|NOT|TO)$/.test(v) ? `\\${v}` : v}${n.fuzzy ? '~' : '*'}`;
        }
        return `${f}${word(n.value)}`;
      }
      case 'phrase':
        return `${n.field ? `${n.field}:` : ''}${quote(n.value)}`;
      case 'range': {
        if (n.to === null && n.from !== null) return `${n.field}:${n.fromInclusive ? '>=' : '>'}${word(n.from)}`;
        if (n.from === null && n.to !== null) return `${n.field}:${n.toInclusive ? '<=' : '<'}${word(n.to)}`;
        return `${n.field}:${n.fromInclusive ? '[' : '{'}${bound(n.from)} TO ${bound(n.to)}${n.toInclusive ? ']' : '}'}`;
      }
    }
  };
  return fmt(ast, 0);
}

/** Every term/phrase/range node (for field resolution, highlights, suggestion chips). */
export function searchLeaves(ast: SearchNode | null): Exclude<SearchNode, { type: 'and' | 'or' | 'not' }>[] {
  if (!ast) return [];
  if (ast.type === 'and' || ast.type === 'or') return ast.children.flatMap(searchLeaves);
  if (ast.type === 'not') return searchLeaves(ast.child);
  return [ast];
}

/** Leaves that are not under a NOT (what ranking and highlighting should look for). */
export function positiveLeaves(ast: SearchNode | null): Exclude<SearchNode, { type: 'and' | 'or' | 'not' }>[] {
  if (!ast) return [];
  if (ast.type === 'and' || ast.type === 'or') return ast.children.flatMap(positiveLeaves);
  if (ast.type === 'not') return [];
  return [ast];
}

// --- Arabic-aware folding (T8.02) -------------------------------------------------------------------------------
// Mirrors the SQL function `dms_fold` (migrations 0027, 0038): applied to every text that enters a tsvector and every query.

const ARABIC_DIACRITICS = /[\u064B-\u065F\u0670\u0640]/g;
const FOLD_FROM = '\u0622\u0623\u0625\u0671\u0649\u0629\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06F0\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7\u06F8\u06F9';
const FOLD_TO = '\u0627\u0627\u0627\u0627\u064A\u06470123456789' + '0123456789';
/** Arabic presentation forms (U+FB50-FDFF, U+FE70-FEFC, lam-alef ligatures included): old PDF text layers keep them. */
const PRESENTATION_FORMS = /[\uFB50-\uFDFF\uFE70-\uFEFC]/g;
const baseLetters = (s: string): string => s.replace(PRESENTATION_FORMS, (c) => c.normalize('NFKC').trim());
const FOLD_MAP = new Map<string, string>([...FOLD_FROM].map((c, i) => [c, FOLD_TO[i] as string]));

/** True when the text has Arabic-script characters (Arabic, Persian, Urdu share the block). */
export function hasArabicScript(s: string): boolean {
  return /[\u0600-\u06FF]/.test(s);
}

/**
 * Presentation forms as base letters, NFC, tashkeel and tatweel removed, alef forms folded to bare alef, alef maqsura to ya, teh marbuta to heh,
 * Arabic-Indic and Persian digits to ASCII. Latin text is unchanged.
 */
export function foldSearchText(s: string): string {
  return [...baseLetters(s).normalize('NFC').replace(ARABIC_DIACRITICS, '')].map((c) => FOLD_MAP.get(c) ?? c).join('');
}

/** Folds one character: '' when removed, two for a lam-alef ligature. Used to align a folded snippet with the original text. */
function foldChar(c: string): string {
  return [...baseLetters(c).replace(ARABIC_DIACRITICS, '')].map((x) => FOLD_MAP.get(x) ?? x).join('');
}

/**
 * A `ts_headline` snippet is computed on the folded text (so it matches the folded index). This puts the same
 * start/stop marks around the same words of the ORIGINAL text: tashkeel, original alef forms and digits survive.
 * Returns null when the snippet cannot be located (the caller keeps the folded snippet).
 */
export function remapHighlight(original: string, foldedSnippet: string, start: string, stop: string): string | null {
  const chars = [...original];
  const foldedChars: string[] = [];
  const offsets: number[] = []; // folded index -> original char index
  chars.forEach((c, i) => {
    const f = foldChar(c);
    for (const fc of f) {
      foldedChars.push(fc);
      offsets.push(i);
    }
  });
  const folded = foldedChars.join('');
  // Fragments of the snippet are separated by ' … ' (and may be cut mid-text): locate each plain fragment.
  const parts = foldedSnippet.split(' … ');
  const out: string[] = [];
  let from = 0;
  let copied = 0; // original characters already written (a ligature spans two folded positions)
  for (const part of parts) {
    const plain = part.split(start).join('').split(stop).join('');
    const at = folded.indexOf(plain, from);
    if (at < 0) return null;
    from = at + plain.length;
    // Walk the marked part, copying original characters between folded positions.
    let fp = at;
    let o = '';
    const pieces = part.split(new RegExp(`(${start}|${stop})`));
    for (const piece of pieces) {
      if (piece === start || piece === stop) {
        o += piece;
        continue;
      }
      const n = [...piece].length;
      if (n === 0) continue;
      const a = Math.max(offsets[fp] as number, copied);
      let b = fp + n < offsets.length ? (offsets[fp + n] as number) : chars.length;
      // A piece ending inside a ligature takes the whole ligature.
      if (b === offsets[fp + n - 1]) b += 1;
      copied = b;
      // include trailing removed marks (tashkeel after the last letter) only up to the next kept letter
      o += chars.slice(a, b).join('');
      fp += n;
    }
    out.push(o);
  }
  return out.join(' … ');
}
