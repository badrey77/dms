/**
 * Compile a search request (query AST + facet filters) into a provider predicate (T5.04, phase5-interfaces §1.1).
 * Names are resolved here, with the tenant's catalog (templates, searchable fields, users), so providers only see
 * ids, field kinds and normalised values. Errors are `400 SEARCH_QUERY_INVALID`.
 */
import type { SearchFilters } from '@dms/contracts';
import { DOCUMENT_STATUSES } from '@dms/contracts';
import { parseSearchQuery, type SearchNode } from '@dms/domain/search-query';
import type { Bound, FieldKind, Pred, RangeBounds, RankTerm } from '@dms/search';
import { AppError } from '../platform/errors.js';

export interface CatalogTemplate {
  id: string;
  key: string;
  name: string;
}

export interface CatalogField {
  key: string;
  label: string;
  type: string;
  templateId: string;
  position: number;
}

/** What the compiler needs from the tenant (loaded per request; users resolved lazily). */
export interface SearchCatalog {
  templates: CatalogTemplate[];
  /** Searchable, non-retired template fields. */
  fields: CatalogField[];
  /** User ids whose email, display name or id equals `value` (case-insensitive). */
  resolveUsers(value: string): Promise<string[]>;
}

export interface CompiledSearch {
  ast: SearchNode | null;
  pred: Pred;
  rank: RankTerm[];
  fuzzy: string[];
  /** The query has full-text terms (default sort: relevance). */
  hasText: boolean;
  /** Template ids the request pins to (filters or a top-level `template:` term), for field facets. */
  templateIds: string[];
}

const SPECIAL_FIELDS = new Set(['name', 'text', 'content', 'tag', 'tags', 'template', 'type', 'status', 'author', 'created', 'modified', 'updated']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const NUMBER_RE = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

function invalid(message: string, offset?: number): AppError {
  return new AppError('SEARCH_QUERY_INVALID', offset === undefined ? message : `${message} (at character ${offset + 1})`, {
    errors: [{ path: 'q', message, code: 'SEARCH_QUERY_INVALID' }],
  });
}

export function fieldKind(type: string): FieldKind {
  switch (type) {
    case 'number':
    case 'money':
      return 'number';
    case 'date':
      return 'date';
    case 'datetime':
      return 'datetime';
    case 'boolean':
      return 'boolean';
    case 'user':
      return 'user';
    default:
      return 'text';
  }
}

function nextDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

function validDate(v: string): boolean {
  return DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
}

/** A whole day as a range on a date or timestamp. */
function dayRange(d: string): RangeBounds {
  return { lower: { value: d, inclusive: true }, upper: { value: nextDay(d), inclusive: false } };
}

function checkBound(kind: FieldKind | 'timestamp', v: string, field: string): string {
  if (kind === 'number') {
    if (!NUMBER_RE.test(v)) throw invalid(`${field}: "${v}" is not a number`);
    return v;
  }
  if (kind === 'date') {
    if (!validDate(v)) throw invalid(`${field}: "${v}" is not a date (YYYY-MM-DD)`);
    return v;
  }
  if (kind === 'datetime' || kind === 'timestamp') {
    if (validDate(v)) return v;
    if (!DATETIME_RE.test(v) || Number.isNaN(Date.parse(v))) throw invalid(`${field}: "${v}" is not a date or timestamp`);
    return v;
  }
  throw invalid(`${field} does not take a range`);
}

function rangeOf(kind: FieldKind | 'timestamp', n: Extract<SearchNode, { type: 'range' }>): RangeBounds {
  const b = (v: string | null, inclusive: boolean): Bound | null => (v === null ? null : { value: checkBound(kind, v, n.field), inclusive });
  let lower = b(n.from, n.fromInclusive);
  let upper = b(n.to, n.toInclusive);
  // Day granularity on timestamps: `<= 2026-12-31` includes that day, `> 2026-01-01` starts the next day.
  if (kind === 'datetime' || kind === 'timestamp') {
    if (upper && validDate(upper.value) && upper.inclusive) upper = { value: nextDay(upper.value), inclusive: false };
    if (lower && validDate(lower.value) && !lower.inclusive) lower = { value: nextDay(lower.value), inclusive: true };
  }
  return { lower, upper };
}

function anyOf(preds: Pred[]): Pred {
  if (!preds.length) return { k: 'none' };
  return preds.length === 1 ? preds[0]! : { k: 'or', children: preds };
}

export class SearchCompiler {
  constructor(private readonly catalog: SearchCatalog) {}

  async compile(q: string | undefined, filters: SearchFilters | undefined, opts: { fuzzy?: boolean } = {}): Promise<CompiledSearch> {
    const parsed = parseSearchQuery(q ?? '');
    if (!parsed.ok) throw invalid(parsed.error.message, parsed.error.offset);
    const state = { rank: [] as RankTerm[], fuzzy: [] as string[], hasText: false, fuzzyAll: opts.fuzzy === true };
    const parts: Pred[] = [];
    const templateIds = new Set<string>();
    if (parsed.ast) {
      parts.push(await this.node(parsed.ast, state, true));
      const top = parsed.ast.type === 'and' ? parsed.ast.children : [parsed.ast];
      for (const n of top) {
        if ((n.type === 'term' || n.type === 'phrase') && (n.field === 'template' || n.field === 'type')) {
          const ids = this.templatesFor(n.value);
          if (ids.length === 1) templateIds.add(ids[0]!);
        }
      }
    }
    if (filters) parts.push(...(await this.filters(filters, templateIds)));
    const pred: Pred = parts.length === 0 ? { k: 'all' } : parts.length === 1 ? parts[0]! : { k: 'and', children: parts };
    return { ast: parsed.ast, pred, rank: state.rank, fuzzy: state.fuzzy, hasText: state.hasText, templateIds: [...templateIds] };
  }

  private templatesFor(value: string): string[] {
    const v = value.toLowerCase();
    return this.catalog.templates.filter((t) => t.key.toLowerCase() === v || t.name.toLowerCase() === v || t.id === v).map((t) => t.id);
  }

  private async filters(f: SearchFilters, templateIds: Set<string>): Promise<Pred[]> {
    const out: Pred[] = [];
    if (f.template?.length) {
      out.push({ k: 'template', ids: f.template });
      if (f.template.length === 1) templateIds.add(f.template[0]!);
    }
    if (f.tag?.length) out.push(anyOf(f.tag.map((value) => ({ k: 'tag', value }))));
    if (f.status?.length) out.push({ k: 'status', values: f.status });
    if (f.author?.length) out.push({ k: 'author', ids: f.author });
    if (f.modified) {
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const range: RangeBounds =
        f.modified === 'older' ? { lower: null, upper: { value: ago(365), inclusive: false } } : { lower: { value: ago({ '7d': 7, '30d': 30, '365d': 365 }[f.modified]), inclusive: true }, upper: null };
      out.push({ k: 'date', column: 'modified', range });
    }
    const fieldFilters = Object.entries(f.fields ?? {});
    if (fieldFilters.length > 20) throw invalid('At most 20 field filters');
    for (const [key, values] of fieldFilters) {
      if (!values.length) continue;
      if (values.length > 50) throw invalid(`${key}: at most 50 values`);
      const kind = this.kindOf(key);
      out.push(await this.fieldEq(key, kind, values));
    }
    return out;
  }

  private kindOf(key: string): FieldKind {
    const fs = this.catalog.fields.filter((f) => f.key === key);
    if (!fs.length) throw invalid(`Unknown field "${key}"`);
    // The same key with several types: the first template's (by name) decides; guarded casts make others no-match.
    return fieldKind(fs[0]!.type);
  }

  private async fieldEq(key: string, kind: FieldKind, values: string[]): Promise<Pred> {
    if (kind === 'user') {
      const ids = (await Promise.all(values.map((v) => this.catalog.resolveUsers(v)))).flat();
      return ids.length ? { k: 'field', key, kind, op: 'eq', values: ids } : { k: 'none' };
    }
    if (kind === 'datetime') {
      return anyOf(values.map((v) => (validDate(v) ? { k: 'field', key, kind, op: 'range', range: dayRange(v) } : { k: 'field', key, kind, op: 'range', range: { lower: { value: checkBound(kind, v, key), inclusive: true }, upper: { value: v, inclusive: true } } })));
    }
    if (kind === 'number' || kind === 'date') for (const v of values) checkBound(kind, v, key);
    if (kind === 'boolean') {
      for (const v of values) if (v !== 'true' && v !== 'false') throw invalid(`${key}: use true or false`);
    }
    return { k: 'field', key, kind, op: 'eq', values };
  }

  private async node(n: SearchNode, st: { rank: RankTerm[]; fuzzy: string[]; hasText: boolean; fuzzyAll: boolean }, positive: boolean): Promise<Pred> {
    switch (n.type) {
      case 'and':
      case 'or':
        return { k: n.type, children: await Promise.all(n.children.map((c) => this.node(c, st, positive))) };
      case 'not':
        return { k: 'not', child: await this.node(n.child, st, !positive) };
      case 'range':
        return this.range(n);
      case 'term':
      case 'phrase':
        return this.leaf(n, st, positive);
    }
  }

  private async leaf(
    n: Extract<SearchNode, { type: 'term' | 'phrase' }>,
    st: { rank: RankTerm[]; fuzzy: string[]; hasText: boolean; fuzzyAll: boolean },
    positive: boolean,
  ): Promise<Pred> {
    const fuzzy = n.type === 'term' && n.fuzzy === true;
    const prefix = n.type === 'term' && n.prefix === true;
    const mode: RankTerm['mode'] = n.type === 'phrase' ? 'phrase' : prefix ? 'prefix' : 'word';
    const textPred = (scope: 'all' | 'name' | 'content'): Pred => {
      if (positive) {
        st.hasText = true;
        if (fuzzy) st.fuzzy.push(n.value);
        else st.rank.push({ mode, value: n.value });
      }
      if (fuzzy) return { k: 'fuzzy', value: n.value };
      const text: Pred = { k: 'text', scope, mode, value: n.value };
      if (st.fuzzyAll && scope !== 'content' && n.type === 'term' && !prefix) {
        if (positive) st.fuzzy.push(n.value);
        return { k: 'or', children: [text, { k: 'fuzzy', value: n.value }] };
      }
      return text;
    };
    const field = n.field;
    if (field === null) return textPred('all');
    switch (field) {
      case 'name':
        return textPred('name');
      case 'text':
      case 'content':
        if (fuzzy) throw invalid(`${field}: ~ is not supported on page text`);
        return textPred('content');
      case 'tag':
      case 'tags':
        if (fuzzy) throw invalid('tag: ~ is not supported');
        return { k: 'tag', value: n.value, ...(prefix ? { prefix: true } : {}) };
      case 'template':
      case 'type': {
        const ids = this.templatesFor(n.value);
        return ids.length ? { k: 'template', ids } : { k: 'none' };
      }
      case 'status': {
        const v = n.value.toLowerCase();
        if (!(DOCUMENT_STATUSES as readonly string[]).includes(v)) throw invalid(`Unknown status "${n.value}"`);
        return { k: 'status', values: [v] };
      }
      case 'author': {
        const ids = await this.catalog.resolveUsers(n.value);
        return ids.length ? { k: 'author', ids } : { k: 'none' };
      }
      case 'created':
      case 'modified':
      case 'updated':
        return { k: 'date', column: field === 'created' ? 'created' : 'modified', range: rangeOf('timestamp', { type: 'range', field, from: n.value, to: n.value, fromInclusive: true, toInclusive: true }) };
    }
    const kind = this.kindOf(field);
    if (prefix || fuzzy) {
      if (kind !== 'text') throw invalid(`${field}: ${prefix ? '*' : '~'} works on text fields only`);
      return { k: 'field', key: field, kind: 'text', op: prefix ? 'prefix' : 'fuzzy', value: n.value };
    }
    return this.fieldEq(field, kind, [n.value]);
  }

  private range(n: Extract<SearchNode, { type: 'range' }>): Pred {
    if (n.field === 'created' || n.field === 'modified' || n.field === 'updated') {
      return { k: 'date', column: n.field === 'created' ? 'created' : 'modified', range: rangeOf('timestamp', n) };
    }
    if (SPECIAL_FIELDS.has(n.field)) throw invalid(`${n.field} does not take a range`);
    const kind = this.kindOf(n.field);
    if (kind === 'text' || kind === 'user' || kind === 'boolean') throw invalid(`${n.field} is a ${kind} field: ranges work on numbers and dates`);
    return { k: 'field', key: n.field, kind, op: 'range', range: rangeOf(kind, n) };
  }
}
