/**
 * Auto-filing and review (Phase 9). Template configuration, rule test and review queue (D-20).
 *
 *   PUT/PATCH /templates (T9.01)   `classificationRules`, `extractionHints` (template) and `extractionHints` (field) are checked
 *                                  against the shapes below (400 VALIDATION_FAILED, `errors[].path`)
 *   GET  /api/v1/admin/classification/rules      admin.templates -> RuleSetPage
 *   POST /api/v1/admin/classification/test       admin.templates -> RuleTestResult (dry run on a document)
 *   GET  /api/v1/review-items                    review.process -> ReviewItemPage (+ `count`)
 *   GET  /api/v1/review-items/{id}               review.process + READ on the document -> ReviewItem + ETag
 *   POST /api/v1/review-items/{id}/claim|release|reclassify|capture|submit|reject, PUT /review-items/{id} (draft)
 */
import { z } from 'zod';

const Uuid = z.string().uuid();
const Unit = z.number().min(0).max(1);

/** A regular expression source: <= 200 characters, compiled with the Phase 4 safety rules. */
const Pattern = z.string().min(1).max(200);

export const DEFAULT_CLASSIFY_THRESHOLD = 0.8;
export const DEFAULT_FIELD_THRESHOLD = 0.8;
export const REVIEW_LEASE_MINUTES = 15;

export const KeywordRule = z
  .object({
    pattern: Pattern.describe('A word or phrase (`kind: keyword`, case and diacritics ignored, Arabic folded) or a regular expression'),
    kind: z.enum(['keyword', 'regex']).default('keyword'),
    weight: z.number().min(0.01).max(100).default(1),
    pages: z.array(z.number().int().min(1)).max(50).optional().describe('Only these pages (default: all)'),
  })
  .meta({ id: 'KeywordRule' });
export type KeywordRule = z.infer<typeof KeywordRule>;

export const SourceRule = z
  .object({
    folderId: Uuid.optional().describe('The document is captured into this folder (its Inbox)'),
    origin: z.enum(['upload', 'scan', 'email', 'form', 'bulk', 'api', 'mobile']).optional().describe('The ingest source'),
    confidence: z.number().min(0).max(1).default(0.9),
  })
  .refine((s) => s.folderId || s.origin, { message: 'folderId or origin is required' })
  .meta({ id: 'SourceRule' });
export type SourceRule = z.infer<typeof SourceRule>;

export const BarcodeRule = z
  .object({ pattern: Pattern, confidence: z.number().min(0).max(1).default(0.95) })
  .meta({ id: 'BarcodeRule' });
export type BarcodeRule = z.infer<typeof BarcodeRule>;

/** `template.classification_rules`. Evidence kinds combine as 1 - (1 - c1)(1 - c2)... */
export const ClassificationRules = z
  .object({
    threshold: z.number().min(0).max(1).default(DEFAULT_CLASSIFY_THRESHOLD).describe('Below this confidence the document goes to review'),
    keywords: z.array(KeywordRule).max(100).default([]),
    target: z.number().min(0.01).max(10000).optional().describe('Matched keyword weight that gives confidence 1 (default 60% of the total weight)'),
    sources: z.array(SourceRule).max(50).default([]),
    barcodes: z.array(BarcodeRule).max(20).default([]),
  })
  .meta({ id: 'ClassificationRules' });
export type ClassificationRules = z.infer<typeof ClassificationRules>;

/** `template.extraction_hints`. */
export const TemplateExtractionHints = z
  .object({
    minConfidence: z.number().min(0).max(1).default(DEFAULT_FIELD_THRESHOLD).describe('A value below this confidence goes to review'),
    duplicateKey: z.array(z.string().min(1).max(63)).max(5).default([]).describe('Field keys that together identify a document (vendor + invoice number)'),
  })
  .meta({ id: 'TemplateExtractionHints' });
export type TemplateExtractionHints = z.infer<typeof TemplateExtractionHints>;

export const AnchorHint = z
  .object({
    text: Pattern.describe('The label printed next to the value (words in order; case and Arabic variants folded)'),
    regex: z.boolean().default(false),
    page: z.number().int().min(1).optional(),
    position: z
      .enum(['right', 'below', 'rightOrBelow', 'leftOf', 'rightOf'])
      .default('rightOrBelow')
      .describe('Where the value is, relative to the label. `right` means after the label in reading order (left of a right-to-left label); `leftOf` and `rightOf` are physical sides whatever the direction'),
    maxWords: z.number().int().min(1).max(30).default(6),
  })
  .meta({ id: 'AnchorHint' });

export const ZoneHint = z
  .object({ page: z.number().int().min(1).default(1), x: Unit, y: Unit, w: Unit, h: Unit })
  .meta({ id: 'ZoneHint' });

/** `template_field.extraction_hints`. Strategies run in this order; the first that yields a value wins. */
export const FieldExtractionHints = z
  .object({
    manifestKey: z.string().min(1).max(100).optional().describe('Key of the capture manifest (`manifest.values`)'),
    barcode: z.object({ pattern: Pattern.optional(), group: z.number().int().min(0).max(9).default(0) }).optional(),
    anchor: AnchorHint.optional(),
    zone: ZoneHint.optional().describe('Absolute zone in 0..1 page space (top-left origin)'),
    regex: z
      .object({ pattern: Pattern, group: z.number().int().min(0).max(9).default(1), page: z.number().int().min(1).optional() })
      .optional()
      .describe('Applied to the anchor or zone text when there is one, else to the page text(s)'),
    confidence: z.number().min(0).max(1).default(1).describe('Rule confidence, multiplied with the OCR word confidence'),
    dateOrder: z.enum(['dmy', 'mdy', 'ymd']).default('dmy'),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  })
  .meta({ id: 'FieldExtractionHints' });
export type FieldExtractionHints = z.infer<typeof FieldExtractionHints>;

/** Page position of a value in the OCR word coordinate system: 0..1 of the page, top-left origin, unrotated. */
export const ValueBox = z.object({ page: z.number().int().min(1), x: Unit, y: Unit, w: Unit, h: Unit }).meta({ id: 'ValueBox' });
export type ValueBox = z.infer<typeof ValueBox>;

// ---- reasons ----

export const REVIEW_REASON_CODES = [
  'LOW_CLASSIFICATION',
  'REQUIRED_MISSING',
  'LOW_CONFIDENCE',
  'INVALID_VALUE',
  'POSSIBLE_DUPLICATE',
  'LOOKUP_FAILED',
  'MANUAL_HOLD',
] as const;
export const ReviewReasonCode = z.enum(REVIEW_REASON_CODES);
export type ReviewReasonCode = z.infer<typeof ReviewReasonCode>;

export const ReviewReason = z
  .object({
    code: ReviewReasonCode,
    field: z.string().optional().describe('Field key (all codes except LOW_CLASSIFICATION and POSSIBLE_DUPLICATE)'),
    confidence: z.number().min(0).max(1).optional(),
    threshold: z.number().min(0).max(1).optional(),
    message: z.string().optional(),
    documentIds: z.array(Uuid).optional().describe('POSSIBLE_DUPLICATE: the other documents'),
    templateId: Uuid.optional(),
  })
  .meta({ id: 'ReviewReason' });
export type ReviewReason = z.infer<typeof ReviewReason>;

// ---- classification / test ----

export const ClassificationMatch = z
  .object({
    kind: z.enum(['keyword', 'regex', 'source', 'barcode']),
    rule: z.string(),
    weight: z.number(),
    page: z.number().int().optional(),
  })
  .meta({ id: 'ClassificationMatch' });

export const ClassificationCandidate = z
  .object({
    templateId: Uuid,
    key: z.string(),
    name: z.string(),
    confidence: z.number().min(0).max(1),
    threshold: z.number().min(0).max(1),
    matches: z.array(ClassificationMatch),
  })
  .meta({ id: 'ClassificationCandidate' });
export type ClassificationCandidate = z.infer<typeof ClassificationCandidate>;

export const ExtractedValue = z
  .object({
    value: z.unknown().nullable().describe('Typed and normalized (ISO date, number, {amount, currency}); null when the raw text is not valid for the type'),
    raw: z.string().nullable().describe('The text read from the page'),
    confidence: z.number().min(0).max(1),
    source: z.enum(['extraction', 'review', 'manifest']),
    bbox: ValueBox.nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
  })
  .meta({ id: 'ExtractedValue' });
export type ExtractedValue = z.infer<typeof ExtractedValue>;

export const RuleSet = z
  .object({
    templateId: Uuid,
    key: z.string(),
    name: z.string(),
    status: z.enum(['draft', 'active', 'retired']),
    classificationRules: ClassificationRules.nullable(),
    extractionHints: TemplateExtractionHints.nullable(),
  })
  .meta({ id: 'RuleSet' });
export const RuleSetPage = z.object({ items: z.array(RuleSet) }).meta({ id: 'RuleSetPage' });

export const RuleTestRequest = z
  .object({
    documentId: Uuid,
    templateId: Uuid.optional().describe('Also run extraction for this template (default: the best candidate)'),
    extract: z.boolean().default(true),
  })
  .meta({ id: 'RuleTestRequest' });
export type RuleTestRequest = z.infer<typeof RuleTestRequest>;

export const RuleTestResult = z
  .object({
    documentId: Uuid,
    candidates: z.array(ClassificationCandidate),
    best: ClassificationCandidate.nullable(),
    templateId: Uuid.nullable(),
    values: z.record(z.string(), ExtractedValue).nullable(),
  })
  .meta({ id: 'RuleTestResult' });

// ---- review queue ----

export const ReviewStatus = z.enum(['open', 'claimed', 'resolved', 'rejected']);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

export const ReviewItem = z
  .object({
    id: Uuid,
    jobId: Uuid,
    documentId: Uuid,
    documentName: z.string(),
    versionId: Uuid.nullable(),
    versionNo: z.number().int().nullable().describe('Number of the version the values were read on (page images: `?version=`)'),
    folderId: Uuid.nullable(),
    pageCount: z.number().int().nullable(),
    status: ReviewStatus,
    reasons: z.array(ReviewReason),
    templateId: Uuid.nullable().describe('The template the classification proposed (null: none reached the threshold)'),
    classification: z.object({ confidence: z.number().min(0).max(1).nullable(), candidates: z.array(ClassificationCandidate) }),
    proposed: z.record(z.string(), ExtractedValue).describe('By field key of the proposed template'),
    draft: z.object({ templateId: Uuid.nullable().optional(), values: z.record(z.string(), ExtractedValue) }).nullable(),
    claimedBy: z.object({ id: Uuid, displayName: z.string().nullable() }).nullable(),
    leaseUntil: z.string().nullable(),
    claimedByMe: z.boolean(),
    createdAt: z.string(),
    resolvedAt: z.string().nullable(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'ReviewItem' });
export type ReviewItem = z.infer<typeof ReviewItem>;

export const ListReviewQuery = z.object({
  status: z.enum(['open', 'claimed', 'active', 'resolved', 'rejected', 'all']).default('active').describe('`active` = open or claimed'),
  templateId: Uuid.optional(),
  reason: ReviewReasonCode.optional(),
  folderId: Uuid.optional(),
  claimed: z.enum(['me', 'unclaimed', 'others']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListReviewQuery = z.infer<typeof ListReviewQuery>;

export const ReviewItemPage = z
  .object({ items: z.array(ReviewItem), nextCursor: z.string().nullable(), count: z.number().int().describe('Open and claimed items visible to the caller (the badge)') })
  .meta({ id: 'ReviewItemPage' });
export type ReviewItemPage = z.infer<typeof ReviewItemPage>;

export const ReviewItemIdParam = z.object({ id: Uuid });

export const ReviewDraftRequest = z
  .object({
    templateId: Uuid.nullable().optional(),
    values: z.record(z.string(), z.object({ value: z.unknown().nullable(), bbox: ValueBox.nullable().optional() })),
  })
  .meta({ id: 'ReviewDraftRequest' });
export type ReviewDraftRequest = z.infer<typeof ReviewDraftRequest>;

export const ReviewSubmitRequest = z
  .object({
    templateId: Uuid.nullable().optional(),
    values: z.record(z.string(), z.object({ value: z.unknown().nullable(), bbox: ValueBox.nullable().optional() })).optional().describe('Overlays the draft; absent fields keep the draft, then the proposal'),
  })
  .meta({ id: 'ReviewSubmitRequest' });
export type ReviewSubmitRequest = z.infer<typeof ReviewSubmitRequest>;

export const ReviewRejectRequest = z.object({ reason: z.string().trim().min(1).max(500) }).meta({ id: 'ReviewRejectRequest' });
export type ReviewRejectRequest = z.infer<typeof ReviewRejectRequest>;

export const ReviewReclassifyRequest = z.object({ templateId: Uuid }).meta({ id: 'ReviewReclassifyRequest' });

export const ReviewCaptureRequest = z
  .object({
    fieldKey: z.string().min(1).max(63),
    page: z.number().int().min(1),
    x: Unit,
    y: Unit,
    w: Unit.optional().describe('With w and h: the words inside the box; without: the word under the point (x, y)'),
    h: Unit.optional(),
  })
  .meta({ id: 'ReviewCaptureRequest' });
export type ReviewCaptureRequest = z.infer<typeof ReviewCaptureRequest>;

export const ReviewCaptureResult = z
  .object({ fieldKey: z.string(), captured: ExtractedValue.nullable().describe('null: no word at that place') })
  .meta({ id: 'ReviewCaptureResult' });
