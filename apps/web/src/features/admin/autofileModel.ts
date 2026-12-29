import type { ClassificationRules, Template, TemplateExtractionHints, TemplateFieldExtractionHints } from '@dms/api-client';

/**
 * Form model of a template's auto-filing configuration (T9.43): numbers stay strings while editing, empty sections are left out of the
 * request. Wire shapes: `classificationRules`, `extractionHints` (template) and `extractionHints` (field), docs/planning/phase9-interfaces.md §2.
 */

export interface KeywordRow {
  pattern: string;
  kind: 'keyword' | 'regex';
  weight: string;
  /** Comma separated page numbers; empty = all pages. */
  pages: string;
}
export interface SourceRow {
  by: 'folder' | 'origin';
  folderId: string;
  folderName: string;
  origin: string;
  confidence: string;
}
export interface BarcodeRow {
  pattern: string;
  confidence: string;
}
export interface RulesDraft {
  threshold: string;
  target: string;
  keywords: KeywordRow[];
  sources: SourceRow[];
  barcodes: BarcodeRow[];
  minConfidence: string;
  duplicateKey: string[];
}
export const ANCHOR_POSITIONS = ['rightOrBelow', 'right', 'below', 'leftOf', 'rightOf'] as const;

export interface FieldHintsDraft {
  manifestKey: string;
  anchorText: string;
  anchorRegex: boolean;
  anchorPage: string;
  anchorPosition: (typeof ANCHOR_POSITIONS)[number];
  anchorMaxWords: string;
  zoneOn: boolean;
  zonePage: string;
  zoneX: string;
  zoneY: string;
  zoneW: string;
  zoneH: string;
  regexPattern: string;
  regexGroup: string;
  regexPage: string;
  barcodePattern: string;
  barcodeGroup: string;
  confidence: string;
  dateOrder: '' | 'dmy' | 'mdy' | 'ymd';
  currency: string;
}

export const ORIGINS = ['upload', 'scan', 'email', 'form', 'bulk', 'api', 'mobile'] as const;

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const num = (s: string): number | undefined => (s.trim() === '' || Number.isNaN(Number(s.replace(',', '.'))) ? undefined : Number(s.replace(',', '.')));
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export const emptyKeyword = (): KeywordRow => ({ pattern: '', kind: 'keyword', weight: '1', pages: '' });
export const emptySource = (): SourceRow => ({ by: 'folder', folderId: '', folderName: '', origin: 'upload', confidence: '0.9' });
export const emptyBarcode = (): BarcodeRow => ({ pattern: '', confidence: '0.95' });

export function rulesFromTemplate(t: Pick<Template, 'classificationRules' | 'extractionHints'>): RulesDraft {
  const r = rec(t.classificationRules) as Partial<ClassificationRules>;
  const h = rec(t.extractionHints) as Partial<TemplateExtractionHints>;
  return {
    threshold: str(r.threshold ?? 0.8),
    target: str(r.target),
    keywords: (r.keywords ?? []).map((k) => ({ pattern: k.pattern, kind: k.kind ?? 'keyword', weight: str(k.weight ?? 1), pages: (k.pages ?? []).join(', ') })),
    sources: (r.sources ?? []).map((s) => ({
      by: s.folderId ? 'folder' : 'origin',
      folderId: s.folderId ?? '',
      folderName: '',
      origin: s.origin ?? 'upload',
      confidence: str(s.confidence ?? 0.9),
    })),
    barcodes: (r.barcodes ?? []).map((b) => ({ pattern: b.pattern, confidence: str(b.confidence ?? 0.95) })),
    minConfidence: str(h.minConfidence ?? 0.8),
    duplicateKey: h.duplicateKey ?? [],
  };
}

/** Whether the draft holds anything: an all-default, empty draft is saved as `null` (no auto-filing for this template). */
export function rulesToWire(d: RulesDraft): { classificationRules: ClassificationRules | null; extractionHints: TemplateExtractionHints | null } {
  const keywords = d.keywords
    .filter((k) => k.pattern.trim() !== '')
    .map((k) => {
      const pages = k.pages.split(/[,\s]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      return { pattern: k.pattern, kind: k.kind, weight: num(k.weight) ?? 1, ...(pages.length ? { pages } : {}) };
    });
  const sources = d.sources
    .filter((s) => (s.by === 'folder' ? s.folderId : s.origin))
    .map((s) => ({ ...(s.by === 'folder' ? { folderId: s.folderId } : { origin: s.origin as (typeof ORIGINS)[number] }), confidence: num(s.confidence) ?? 0.9 }));
  const barcodes = d.barcodes.filter((b) => b.pattern.trim() !== '').map((b) => ({ pattern: b.pattern, confidence: num(b.confidence) ?? 0.95 }));
  const any = keywords.length > 0 || sources.length > 0 || barcodes.length > 0;
  const classificationRules: ClassificationRules | null = any
    ? { threshold: num(d.threshold) ?? 0.8, ...(num(d.target) !== undefined ? { target: num(d.target) } : {}), keywords, sources, barcodes }
    : null;
  const hasHints = d.duplicateKey.length > 0 || (num(d.minConfidence) ?? 0.8) !== 0.8;
  const extractionHints: TemplateExtractionHints | null = hasHints || classificationRules ? { minConfidence: num(d.minConfidence) ?? 0.8, duplicateKey: d.duplicateKey } : null;
  return { classificationRules, extractionHints };
}

export function hintsFromField(h: TemplateFieldExtractionHints | undefined): FieldHintsDraft {
  const x = rec(h);
  const anchor = rec(x.anchor);
  const zone = rec(x.zone);
  const regex = rec(x.regex);
  const barcode = rec(x.barcode);
  return {
    manifestKey: str(x.manifestKey),
    anchorText: str(anchor.text),
    anchorRegex: anchor.regex === true,
    anchorPage: str(anchor.page),
    anchorPosition: ((ANCHOR_POSITIONS as readonly string[]).includes(str(anchor.position)) ? str(anchor.position) : 'rightOrBelow') as FieldHintsDraft['anchorPosition'],
    anchorMaxWords: str(anchor.maxWords ?? 6),
    zoneOn: Object.keys(zone).length > 0,
    zonePage: str(zone.page ?? 1),
    zoneX: str(zone.x),
    zoneY: str(zone.y),
    zoneW: str(zone.w),
    zoneH: str(zone.h),
    regexPattern: str(regex.pattern),
    regexGroup: str(regex.group ?? 1),
    regexPage: str(regex.page),
    barcodePattern: str(barcode.pattern),
    barcodeGroup: str(barcode.group ?? 0),
    confidence: str(x.confidence),
    dateOrder: (['dmy', 'mdy', 'ymd'].includes(str(x.dateOrder)) ? str(x.dateOrder) : '') as FieldHintsDraft['dateOrder'],
    currency: str(x.currency),
  };
}

/** `null` when nothing is set (clears the hints). */
export function hintsToWire(d: FieldHintsDraft): TemplateFieldExtractionHints {
  const out: Record<string, unknown> = {};
  if (d.manifestKey.trim()) out.manifestKey = d.manifestKey.trim();
  if (d.barcodePattern.trim()) out.barcode = { pattern: d.barcodePattern, group: num(d.barcodeGroup) ?? 0 };
  if (d.anchorText.trim()) {
    out.anchor = {
      text: d.anchorText,
      regex: d.anchorRegex,
      position: d.anchorPosition,
      maxWords: num(d.anchorMaxWords) ?? 6,
      ...(num(d.anchorPage) !== undefined ? { page: num(d.anchorPage) } : {}),
    };
  }
  if (d.zoneOn) out.zone = { page: num(d.zonePage) ?? 1, x: num(d.zoneX) ?? 0, y: num(d.zoneY) ?? 0, w: num(d.zoneW) ?? 0, h: num(d.zoneH) ?? 0 };
  if (d.regexPattern.trim()) out.regex = { pattern: d.regexPattern, group: num(d.regexGroup) ?? 1, ...(num(d.regexPage) !== undefined ? { page: num(d.regexPage) } : {}) };
  if (d.confidence.trim() && num(d.confidence) !== undefined) out.confidence = num(d.confidence);
  if (d.dateOrder) out.dateOrder = d.dateOrder;
  if (d.currency.trim()) out.currency = d.currency.trim().toUpperCase();
  return (Object.keys(out).length ? out : null) as TemplateFieldExtractionHints;
}

/** `errors[].path` of a 400 (`classificationRules.keywords.0.pattern`, `fields.1.extractionHints.regex.pattern`) → message by path. */
export function errorsByPath(errors: ReadonlyArray<{ path: string; message: string }> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of errors ?? []) out[e.path.replace(/\[(\d+)\]/g, '.$1').replace(/^\/|\/$/g, '').replace(/\//g, '.')] ??= e.message;
  return out;
}
