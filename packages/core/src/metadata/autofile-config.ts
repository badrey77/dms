import { ClassificationRules, FieldExtractionHints, TemplateExtractionHints } from '@dms/contracts';
import { safeRegex } from '@dms/domain/autofile';
import { AppError } from '../platform/errors.js';

interface Problem {
  path: string;
  message: string;
}

function zodProblems(prefix: string, issues: readonly { path: PropertyKey[]; message: string }[]): Problem[] {
  return issues.map((i) => ({ path: [prefix, ...i.path.map(String)].filter(Boolean).join('.'), message: i.message }));
}

function patterns(rules: ClassificationRules, prefix: string): Problem[] {
  const out: Problem[] = [];
  rules.keywords.forEach((k, i) => {
    if (k.kind === 'regex' && !safeRegex(k.pattern)) out.push({ path: `${prefix}.keywords.${i}.pattern`, message: 'Not a valid regular expression (nested quantifiers are refused)' });
  });
  rules.barcodes.forEach((b, i) => {
    if (!safeRegex(b.pattern, 'u')) out.push({ path: `${prefix}.barcodes.${i}.pattern`, message: 'Not a valid regular expression' });
  });
  return out;
}

function fieldPatterns(h: FieldExtractionHints, prefix: string): Problem[] {
  const out: Problem[] = [];
  if (h.regex && !safeRegex(h.regex.pattern)) out.push({ path: `${prefix}.regex.pattern`, message: 'Not a valid regular expression (nested quantifiers are refused)' });
  if (h.barcode?.pattern && !safeRegex(h.barcode.pattern, 'u')) out.push({ path: `${prefix}.barcode.pattern`, message: 'Not a valid regular expression' });
  if (h.anchor?.regex && !safeRegex(h.anchor.text)) out.push({ path: `${prefix}.anchor.text`, message: 'Not a valid regular expression' });
  if (!h.manifestKey && !h.barcode && !h.anchor && !h.zone && !h.regex) out.push({ path: prefix, message: 'Give at least one of manifestKey, barcode, anchor, zone or regex' });
  return out;
}

/** T9.01: the classification rules and extraction hints of a template, and the hints of its fields, checked against the Phase 9 shapes. */
export function assertAutofileConfig(input: {
  classificationRules?: Record<string, unknown> | null | undefined;
  extractionHints?: Record<string, unknown> | null | undefined;
  fieldHints?: { path: string; hints: Record<string, unknown> | null | undefined }[];
}): void {
  const problems: Problem[] = [];
  if (input.classificationRules) {
    const r = ClassificationRules.safeParse(input.classificationRules);
    if (!r.success) problems.push(...zodProblems('classificationRules', r.error.issues));
    else problems.push(...patterns(r.data, 'classificationRules'));
  }
  if (input.extractionHints) {
    const r = TemplateExtractionHints.safeParse(input.extractionHints);
    if (!r.success) problems.push(...zodProblems('extractionHints', r.error.issues));
  }
  for (const f of input.fieldHints ?? []) {
    if (!f.hints) continue;
    const r = FieldExtractionHints.safeParse(f.hints);
    if (!r.success) problems.push(...zodProblems(f.path, r.error.issues));
    else problems.push(...fieldPatterns(r.data, f.path));
  }
  if (problems.length) throw new AppError('VALIDATION_FAILED', problems[0]!.message, { errors: problems });
}
