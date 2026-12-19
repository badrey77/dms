import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ClassificationRules,
  DEFAULT_CLASSIFY_THRESHOLD,
  DEFAULT_FIELD_THRESHOLD,
  FieldExtractionHints,
  TemplateExtractionHints,
  type ClassificationCandidate,
  type ExtractedValue,
  type ReviewReason,
} from '@dms/contracts';
import { extractField, indexPage, phraseAt, scoreTemplate, typeRawValue, wordsInBox, joinWords, unionBox, type ClassifyEvidence, type IndexedPage, type Word } from '@dms/domain/autofile';
import { normalizeFieldValue } from '@dms/domain/metadata';
import { sql, type Tx } from '@dms/db';
import { ContentService } from '../../content/content.service.js';
import { TextLayerService } from '../../content/text-layer.service.js';
import { loadFields, type FieldRow } from '../../metadata/field-values.js';

/** Pages read for classification and extraction (the first pages carry the identity of a document). */
export const AUTOFILE_MAX_PAGES = 30;

export interface FieldBundle extends FieldRow {
  hints: FieldExtractionHints | null;
}

export interface TemplateBundle {
  id: string;
  key: string;
  name: string;
  status: 'draft' | 'active' | 'retired';
  rules: ClassificationRules | null;
  hints: TemplateExtractionHints;
  fields: FieldBundle[];
}

export type TxFn = <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>;

/** Port of the lookup hook of `validate` (T9.22): Phase 16 connectors check a value against a line-of-business system. */
export interface LookupPort {
  /** `false`: the value is not known to the external system (reason LOOKUP_FAILED). */
  check(trx: Tx, field: { key: string; lookup?: { connector: string; entity?: string | undefined } | undefined }, value: unknown): Promise<boolean>;
}
export const LOOKUP_PORT = Symbol('LookupPort');

export const NOOP_LOOKUP: LookupPort = { check: async () => true };

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/**
 * The auto-filing engine (T9.20 to T9.22): loads templates with their rules, reads the pages' words, scores
 * classification, extracts and types field values, and evaluates them into review reasons. Used by the stages, the review
 * workbench (re-extract on reclassify, click-to-capture) and the rule test route.
 */
@Injectable()
export class AutoFileService {
  constructor(
    private readonly content: ContentService,
    private readonly textLayer: TextLayerService,
    @Optional() @Inject(LOOKUP_PORT) private readonly lookup?: LookupPort,
  ) {}

  /** Templates (active, or any status with `id`) with parsed rules and hints. `withRules`: only those with classification rules. */
  async loadBundles(trx: Tx, opts: { id?: string; key?: string; withRules?: boolean; statuses?: ('draft' | 'active' | 'retired')[] } = {}): Promise<TemplateBundle[]> {
    let q = trx.selectFrom('template').select(['id', 'key', 'name', 'status', 'classification_rules', 'extraction_hints']).orderBy('name').orderBy('id');
    if (opts.id) q = q.where('id', '=', opts.id);
    if (opts.key) q = q.where('key', '=', opts.key);
    q = q.where('status', 'in', opts.statuses ?? (opts.id ? ['active', 'retired', 'draft'] : ['active']));
    if (opts.withRules) q = q.where('classification_rules', 'is not', null);
    const rows = await q.execute();
    const out: TemplateBundle[] = [];
    for (const r of rows) {
      const rules = r.classification_rules ? ClassificationRules.safeParse(r.classification_rules) : null;
      const hints = TemplateExtractionHints.safeParse(r.extraction_hints ?? {});
      const fields = (await loadFields(trx, r.id)).map<FieldBundle>((f) => {
        const h = f.extractionHints ? FieldExtractionHints.safeParse(f.extractionHints) : null;
        return { ...f, hints: h?.success ? h.data : null };
      });
      out.push({
        id: r.id,
        key: r.key,
        name: r.name,
        status: r.status as TemplateBundle['status'],
        rules: rules?.success ? rules.data : null,
        hints: hints.success ? hints.data : TemplateExtractionHints.parse({}),
        fields,
      });
    }
    return out;
  }

  /** The words of the first pages of a version (OCR, else the text layer), indexed for matching. */
  async loadPages(tx: TxFn, versionId: string, opts: { only?: number } = {}): Promise<IndexedPage[]> {
    const located = await tx(async (trx) => {
      const n = Math.min(await this.content.pageCount(trx, versionId), AUTOFILE_MAX_PAGES);
      const out: { pageNo: number; at: NonNullable<Awaited<ReturnType<TextLayerService['locate']>>> }[] = [];
      for (let i = opts.only ?? 1; i <= (opts.only ?? n); i++) {
        const at = await this.textLayer.locate(trx, versionId, i);
        if (at) out.push({ pageNo: i, at });
      }
      return out;
    });
    const pages: IndexedPage[] = [];
    for (let i = 0; i < located.length; i += 6) {
      const batch = await Promise.all(located.slice(i, i + 6).map((l) => this.textLayer.load(l.pageNo, l.at)));
      for (const p of batch) {
        pages.push(
          indexPage({
            pageNo: p.pageNo,
            text: p.text,
            words: p.words.map<Word>((w) => ({ t: w.t, x: w.x, y: w.y, w: w.w, h: w.h, c: w.c ?? 1, ...(w.d && { d: w.d }) })),
            ...(p.dir && { dir: p.dir }),
          }),
        );
      }
    }
    return pages;
  }

  /** Candidates with some evidence, best first. */
  classify(bundles: readonly TemplateBundle[], ev: ClassifyEvidence): ClassificationCandidate[] {
    const out: ClassificationCandidate[] = [];
    for (const b of bundles) {
      if (!b.rules) continue;
      const s = scoreTemplate(b.rules, ev);
      if (!s.matches.length) continue;
      out.push({ templateId: b.id, key: b.key, name: b.name, confidence: s.confidence, threshold: s.threshold ?? DEFAULT_CLASSIFY_THRESHOLD, matches: s.matches });
    }
    return out.sort((a, b) => b.confidence - a.confidence || b.matches.length - a.matches.length || a.key.localeCompare(b.key));
  }

  /** Raw reads of every active field of the template, typed and with confidence and box. */
  extract(bundle: TemplateBundle, ev: { pages: IndexedPage[]; manifest: Record<string, unknown>; barcodes: string[] }): Record<string, ExtractedValue> {
    const out: Record<string, ExtractedValue> = {};
    for (const f of bundle.fields) {
      if (f.retired) continue;
      // T10.20: a bulk manifest column named like the field is its value even when the field has no `manifestKey` hint.
      const given = ev.manifest[f.key];
      if (!f.hints?.manifestKey && given !== undefined && given !== null && String(given).trim() !== '') {
        out[f.key] = this.typed(f, String(given).trim(), { confidence: 1, source: 'manifest', bbox: null });
        continue;
      }
      if (!f.hints) continue;
      const r = extractField(f.hints, ev);
      if (!r) continue;
      out[f.key] = this.typed(f, r.raw, { confidence: r.confidence, source: r.source, bbox: r.bbox });
    }
    return out;
  }

  /** One raw text for a field: typed with the field's type, then checked by the Phase 4 rules (`error` when it fails). */
  typed(
    f: FieldBundle,
    raw: string,
    meta: { confidence: number; source: ExtractedValue['source']; bbox: ExtractedValue['bbox'] },
  ): ExtractedValue {
    const base = { raw, confidence: round4(meta.confidence), source: meta.source, bbox: meta.bbox };
    if (f.multi) return { ...base, value: null, error: { code: 'type', message: `${f.label} takes several values: confirm it in review` } };
    const t = typeRawValue(f, raw, { ...(f.hints?.dateOrder && { dateOrder: f.hints.dateOrder }), ...(f.hints?.currency && { currency: f.hints.currency }) });
    if (!t.ok) return { ...base, value: null, error: { code: t.code, message: t.message } };
    const n = normalizeFieldValue(f, t.value);
    if (n.error) return { ...base, value: null, error: { code: n.error.code, message: n.error.message } };
    return { ...base, value: n.value as unknown, error: null };
  }

  /** A value typed by a person (draft, submit): text is typed like extracted text, anything else is checked as given. Source `review`, confidence 1. */
  fromReviewer(f: FieldBundle, input: unknown, bbox: ExtractedValue['bbox']): ExtractedValue {
    if (input === null || input === undefined || (typeof input === 'string' && input.trim() === '')) {
      return { value: null, raw: null, confidence: 1, source: 'review', bbox, error: null };
    }
    if (typeof input === 'string') return this.typed(f, input, { confidence: 1, source: 'review', bbox });
    const n = normalizeFieldValue(f, input);
    return { value: n.error ? null : (n.value as unknown), raw: JSON.stringify(input), confidence: 1, source: 'review', bbox, error: n.error ? { code: n.error.code, message: n.error.message } : null };
  }

  /**
   * Reasons a set of values needs a person. `confirmed` (the values came back from a reviewer): only required and invalid
   * values count. Duplicates and lookups are separate calls (they need the database).
   */
  reasons(bundle: TemplateBundle, values: Record<string, ExtractedValue>, opts: { confirmed: boolean }): ReviewReason[] {
    const threshold = bundle.hints.minConfidence ?? DEFAULT_FIELD_THRESHOLD;
    const out: ReviewReason[] = [];
    for (const f of bundle.fields) {
      if (f.retired) continue;
      const v = values[f.key];
      if (!v || (v.value === null && !v.error && (v.raw === null || v.raw.trim() === ''))) {
        if (f.required) out.push({ code: 'REQUIRED_MISSING', field: f.key, message: `${f.label} is required` });
        continue;
      }
      if (v.error || v.value === null) {
        out.push({ code: 'INVALID_VALUE', field: f.key, ...(v.error && { message: v.error.message }), confidence: v.confidence });
        continue;
      }
      if (!opts.confirmed && v.source === 'extraction' && v.confidence < threshold) {
        out.push({ code: 'LOW_CONFIDENCE', field: f.key, confidence: v.confidence, threshold });
      }
    }
    return out;
  }

  /** Other documents (not trashed) of the tenant with the same template and the same values for the `duplicateKey` fields. */
  async duplicates(trx: Tx, bundle: TemplateBundle, documentId: string, values: Record<string, ExtractedValue>): Promise<string[]> {
    const keys = bundle.hints.duplicateKey ?? [];
    if (!keys.length) return [];
    let ids = null as Set<string> | null;
    for (const key of keys) {
      const f = bundle.fields.find((x) => x.key === key && !x.retired);
      const v = values[key]?.value;
      if (!f || v === null || v === undefined) return [];
      let q = trx
        .selectFrom('field_value as fv')
        .innerJoin('document as d', (j) => j.onRef('d.id', '=', 'fv.document_id').onRef('d.tenant_id', '=', 'fv.tenant_id'))
        .select('fv.document_id')
        .where('fv.field_id', '=', f.id)
        .where('d.id', '<>', documentId)
        .where('d.template_id', '=', bundle.id)
        .where('d.deleted_at', 'is', null)
        .where('d.status', '<>', 'trashed');
      if (f.type === 'number' || f.type === 'money') q = q.where(sql<boolean>`fv.value_num = ${String(typeof v === 'object' ? (v as { amount: number }).amount : v)}::numeric`);
      else if (f.type === 'date') q = q.where(sql<boolean>`fv.value_date = ${String(v)}::date`);
      else if (f.type === 'boolean') q = q.where('fv.value_bool', '=', v as boolean);
      else q = q.where(sql<boolean>`lower(btrim(fv.value_text)) = ${String(v).trim().toLowerCase()}`);
      const found = new Set<string>((await q.limit(50).execute()).map((r) => r.document_id));
      ids = ids === null ? found : new Set([...ids].filter((x) => found.has(x)));
      if (!ids.size) return [];
    }
    return [...(ids ?? [])].slice(0, 10);
  }

  /** The lookup hook (T9.22): `lookup` fields with a connector are checked by the port; the default accepts everything. */
  async lookupFailures(trx: Tx, bundle: TemplateBundle, values: Record<string, ExtractedValue>): Promise<ReviewReason[]> {
    if (!this.lookup) return [];
    const out: ReviewReason[] = [];
    for (const f of bundle.fields) {
      const v = values[f.key]?.value;
      if (f.retired || f.type !== 'lookup' || !f.validation.lookup || v === null || v === undefined) continue;
      if (!(await this.lookup.check(trx, { key: f.key, lookup: f.validation.lookup }, v))) out.push({ code: 'LOOKUP_FAILED', field: f.key, message: `${f.label}: "${String(v)}" was not found` });
    }
    return out;
  }

  /** The words under a point (`w`, `h` absent) or inside a box of a page, as one value for a field (click-to-capture). */
  capture(f: FieldBundle, page: IndexedPage, at: { x: number; y: number; w?: number | undefined; h?: number | undefined }): ExtractedValue | null {
    let words: Word[];
    if (at.w !== undefined && at.h !== undefined) words = wordsInBox(page, { x: at.x, y: at.y, w: at.w, h: at.h });
    else {
      // The words of a plain-text anchor and of the field label ("Vendor") are labels: a click next to them never takes them.
      const anchor = f.hints?.anchor;
      words = phraseAt(page, at, [...(anchor && !anchor.regex ? anchor.text.split(/\s+/) : []), ...f.label.split(/\s+/)]);
    }

    if (!words.length) return null;
    const raw = joinWords(words);
    const mean = words.reduce((a, w) => a + w.c, 0) / words.length;
    return this.typed(f, raw, { confidence: mean, source: 'review', bbox: unionBox(page.pageNo, words) });
  }
}
