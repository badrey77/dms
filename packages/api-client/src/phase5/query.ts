/**
 * Client-side tokenizer of the search query language (T5.03), used by the QueryInput to show `field:value` and
 * range terms as chips, and by the mocks to evaluate queries. CORE's parser (`@dms/domain/search-query`) stays the
 * authority on the server; this one only needs to round-trip the text: `serializeQuery(parseQuery(q))` keeps every
 * term (whitespace normalized).
 *
 *   word         text term (prefix match)
 *   word~        fuzzy text term
 *   "a phrase"   phrase
 *   key:value    field term (value may be "quoted")
 *   key:[a TO b] inclusive range; `*` leaves one end open
 *   key:>n key:>=n key:<n key:<=n   open range
 */

export type QueryTerm =
  | { kind: 'text'; value: string; fuzzy: boolean }
  | { kind: 'phrase'; value: string }
  | { kind: 'field'; field: string; value: string }
  | { kind: 'range'; field: string; from: string | null; to: string | null; fromInclusive: boolean; toInclusive: boolean };

const FIELD_RE = /^([a-zA-Z_][a-zA-Z0-9_.]*):/;

function readQuoted(s: string, i: number): { value: string; end: number } {
  // s[i] === '"'
  let j = i + 1;
  let value = '';
  while (j < s.length && s[j] !== '"') {
    if (s[j] === '\\' && j + 1 < s.length) j++;
    value += s[j];
    j++;
  }
  return { value, end: Math.min(j + 1, s.length) };
}

function readWord(s: string, i: number): { value: string; end: number } {
  let j = i;
  while (j < s.length && !/\s/.test(s[j]!)) j++;
  return { value: s.slice(i, j), end: j };
}

export function parseQuery(input: string): QueryTerm[] {
  const s = input;
  const terms: QueryTerm[] = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i]!)) {
      i++;
      continue;
    }
    if (s[i] === '"') {
      const { value, end } = readQuoted(s, i);
      if (value.trim()) terms.push({ kind: 'phrase', value });
      i = end;
      continue;
    }
    const field = FIELD_RE.exec(s.slice(i));
    if (field) {
      const name = field[1]!;
      const j = i + field[0].length;
      if (s[j] === '"') {
        const { value, end } = readQuoted(s, j);
        terms.push({ kind: 'field', field: name, value });
        i = end;
        continue;
      }
      if (s[j] === '[' || s[j] === '{') {
        const close = s.indexOf(s[j] === '[' ? ']' : '}', j);
        const closeAny = close >= 0 ? close : s.search(/[\]}]/);
        const endIdx = closeAny >= 0 ? closeAny : s.length;
        const inner = s.slice(j + 1, endIdx);
        const m = /^\s*(\S+)\s+TO\s+(\S+)\s*$/i.exec(inner);
        if (m) {
          const open = (v: string) => (v === '*' ? null : v);
          terms.push({
            kind: 'range',
            field: name,
            from: open(m[1]!),
            to: open(m[2]!),
            fromInclusive: s[j] === '[',
            toInclusive: s[endIdx] !== '}',
          });
          i = endIdx + 1;
          continue;
        }
      }
      const cmp = /^(>=|<=|>|<)(\S+)/.exec(s.slice(j));
      if (cmp) {
        const op = cmp[1]!;
        const v = cmp[2]!;
        terms.push(
          op.startsWith('>')
            ? { kind: 'range', field: name, from: v, to: null, fromInclusive: op === '>=', toInclusive: true }
            : { kind: 'range', field: name, from: null, to: v, fromInclusive: true, toInclusive: op === '<=' },
        );
        i = j + cmp[0].length;
        continue;
      }
      const { value, end } = readWord(s, j);
      if (value) {
        terms.push({ kind: 'field', field: name, value });
        i = end;
        continue;
      }
    }
    const { value, end } = readWord(s, i);
    i = end;
    if (!value) continue;
    const fuzzy = value.length > 1 && value.endsWith('~');
    terms.push({ kind: 'text', value: fuzzy ? value.slice(0, -1) : value, fuzzy });
  }
  return terms;
}

const quote = (v: string) => (v === '' || /[\s"[\]{}]/.test(v) ? `"${v.replace(/(["\\])/g, '\\$1')}"` : v);

export function termToString(t: QueryTerm): string {
  switch (t.kind) {
    case 'text':
      return `${t.value}${t.fuzzy ? '~' : ''}`;
    case 'phrase':
      return `"${t.value.replace(/(["\\])/g, '\\$1')}"`;
    case 'field':
      return `${t.field}:${quote(t.value)}`;
    case 'range':
      if (t.from !== null && t.to !== null) return `${t.field}:${t.fromInclusive ? '[' : '{'}${t.from} TO ${t.to}${t.toInclusive ? ']' : '}'}`;
      if (t.from !== null) return `${t.field}:${t.fromInclusive ? '>=' : '>'}${t.from}`;
      if (t.to !== null) return `${t.field}:${t.toInclusive ? '<=' : '<'}${t.to}`;
      return `${t.field}:[* TO *]`;
  }
}

export function serializeQuery(terms: readonly QueryTerm[]): string {
  return terms.map(termToString).join(' ');
}

/** Chip terms (field and range) vs. free text, for the QueryInput. */
export const isChipTerm = (t: QueryTerm): t is Extract<QueryTerm, { kind: 'field' | 'range' }> => t.kind === 'field' || t.kind === 'range';

/** The free-text part of a query (no field terms, no `~`), e.g. to prefill the viewer's Find. */
export function freeText(terms: readonly QueryTerm[]): string {
  return terms
    .filter((t): t is Extract<QueryTerm, { kind: 'text' | 'phrase' }> => t.kind === 'text' || t.kind === 'phrase')
    .map((t) => t.value)
    .join(' ')
    .trim();
}

/** Splits a highlight snippet on the literal `<mark>` / `</mark>` markers: text parts, alternating with marked parts. */
export function splitSnippet(snippet: string): Array<{ text: string; marked: boolean }> {
  const parts: Array<{ text: string; marked: boolean }> = [];
  let rest = snippet;
  let marked = false;
  while (rest.length) {
    const tag = marked ? '</mark>' : '<mark>';
    const at = rest.indexOf(tag);
    if (at < 0) {
      parts.push({ text: rest, marked });
      break;
    }
    if (at > 0) parts.push({ text: rest.slice(0, at), marked });
    rest = rest.slice(at + tag.length);
    marked = !marked;
  }
  return parts.filter((p) => p.text.length > 0);
}

/** The first marked text of a snippet (what the viewer's Find should look for), or null. */
export function firstMark(snippet: string): string | null {
  return splitSnippet(snippet).find((p) => p.marked)?.text ?? null;
}
