/**
 * Content read API (PIPE, Phase 1 T1.28). Contract stubs (T0.24; D-15, MASTER_PLAN §3.5).
 * Every route loads the document through `DocumentAccessService` (404 without READ_META).
 *
 *   GET /api/v1/documents/{id}/pages/{n}?version=&size=thumb|view|zoom
 *       -> 200 image/webp, streamed, `Cache-Control: private`, view audited
 *   GET /api/v1/documents/{id}/thumbnail?version=      -> 200 image/webp
 *   GET /api/v1/documents/{id}/content?version=&disposition=inline
 *       -> 200/206 streamed with HTTP Range (pdf.js); READ_CONTENT; view audited (T3.23)
 *   GET /api/v1/documents/{id}/content?version=&disposition=attachment
 *       -> 302 to a presigned URL (60 s); DOWNLOAD right; audited
 *   GET /api/v1/documents/{id}/renditions?version=     -> 200 RenditionList
 *   GET /api/v1/documents/{id}/renditions/{kind}?version= -> 200/206 document-level rendition (normalized_pdf)
 *   GET /api/v1/documents/{id}/pages/{n}/text?version= -> 200 PageText (text layer: T3.23)
 */
import { z } from 'zod';

export const PagePreset = z.enum(['thumb', 'view', 'zoom']);
export type PagePreset = z.infer<typeof PagePreset>;

/** Pixel/DPI targets for the presets (sidecar `/render`, T1.27). */
export const PAGE_PRESETS = {
  thumb: { maxEdgePx: 256 },
  view: { dpi: 150 },
  zoom: { dpi: 300 },
} as const;

const VersionNo = z.coerce.number().int().min(1);

/**
 * Which copy of a redacted version is read (Phase 11, D-18). Without either flag a caller who holds VIEW_UNREDACTED gets the
 * original and everybody else the redacted copy. `original=true` needs VIEW_UNREDACTED (403 otherwise); `redacted=true` asks
 * a VIEW_UNREDACTED holder for the redacted copy (the rendition switcher). Both together are refused (400).
 */
const VariantFlags = {
  original: z.stringbool().optional().describe('The original even when the version is redacted (needs VIEW_UNREDACTED)'),
  redacted: z.stringbool().optional().describe('The latest redacted copy, also for a caller who could read the original'),
};

export const DocumentIdParam = z.object({ id: z.string().uuid() });

export const PageParams = z.object({
  id: z.string().uuid(),
  n: z.coerce.number().int().min(1).describe('1-based page number'),
});

export const GetPageQuery = z.object({
  version: VersionNo.optional().describe('Version number; default current'),
  size: PagePreset.default('view'),
  ...VariantFlags,
});
export type GetPageQuery = z.infer<typeof GetPageQuery>;

export const GetThumbnailQuery = z.object({
  version: VersionNo.optional(),
  ...VariantFlags,
});

export const GetContentQuery = z.object({
  version: VersionNo.optional(),
  disposition: z.enum(['inline', 'attachment']).default('attachment'),
  ...VariantFlags,
});
export type GetContentQuery = z.infer<typeof GetContentQuery>;

export const GetPageTextQuery = z.object({
  version: VersionNo.optional().describe('Version number; default current'),
  ...VariantFlags,
});
export type GetPageTextQuery = z.infer<typeof GetPageTextQuery>;

/** Document-level renditions served by `GET /documents/{id}/renditions/{kind}` (pdf.js input for images). */
export const StreamableRenditionKind = z.enum(['normalized_pdf', 'redacted_pdf']);
export type StreamableRenditionKind = z.infer<typeof StreamableRenditionKind>;

export const RenditionKindParams = z.object({
  id: z.string().uuid(),
  kind: StreamableRenditionKind,
});

export const GetRenditionQuery = z.object({
  version: VersionNo.optional().describe('Version number; default current'),
  ...VariantFlags,
});

export const RenditionKind = z.enum([
  'normalized_pdf',
  'searchable_pdf',
  'page_image',
  'thumbnail',
  'ocr_text',
  'ocr_words',
  'email_body_pdf',
  'redacted_pdf',
  'redacted_page_image',
  'preview',
]);
export type RenditionKind = z.infer<typeof RenditionKind>;

/** D-15: a rendition row exists only once its blob exists (no status). */
export const Rendition = z
  .object({
    id: z.string().uuid(),
    versionNo: z.number().int().min(1),
    kind: RenditionKind,
    pageNo: z.number().int().min(1).nullable(),
    contentType: z.string(),
    size: z.number().int().min(0),
    createdAt: z.string().datetime(),
  })
  .meta({ id: 'Rendition' });
export type Rendition = z.infer<typeof Rendition>;

/** One copy of the version the caller may switch to (the rendition switcher: `Original | Redacted r1`). */
export const RenditionVariant = z
  .object({
    kind: z.enum(['original', 'redacted']),
    revision: z.number().int().min(1).nullable().describe('Redaction revision (`Redacted r1`); null for the original'),
    createdAt: z.string().datetime().nullable().describe('When the redacted copy was completed; null for the original'),
  })
  .meta({ id: 'RenditionVariant' });
export type RenditionVariant = z.infer<typeof RenditionVariant>;

export const RedactionState = z
  .object({
    state: z.enum(['none', 'pending', 'applied']).describe('none: never redacted; pending: a run is open and no copy exists for this caller yet; applied: a redacted copy exists'),
    revision: z.number().int().min(1).nullable().describe('Latest completed revision'),
    canViewUnredacted: z.boolean().describe('The caller holds VIEW_UNREDACTED on the document'),
    activeRun: z.object({ id: z.string().uuid(), revision: z.number().int().min(1), status: z.enum(['requested', 'running']) }).nullable(),
  })
  .meta({ id: 'RedactionState' });
export type RedactionState = z.infer<typeof RedactionState>;

export const RenditionList = z
  .object({
    items: z.array(Rendition),
    variants: z.array(RenditionVariant).describe('Copies the caller may read: `original` only with VIEW_UNREDACTED; `redacted` once a revision is complete'),
    redaction: RedactionState,
  })
  .meta({ id: 'RenditionList' });
export type RenditionList = z.infer<typeof RenditionList>;

/**
 * A word (MASTER_PLAN §3.5): `x`,`y` is its top-left corner and `w`,`h` its size, as fractions (0..1) of the
 * displayed page: origin at the top-left, page rotation applied, the same frame as the rendered page images
 * and pdf.js viewports. Multiply by the rendered width/height to get pixels. `c` is the OCR confidence
 * (absent for the text layer).
 */
export const WordBox = z
  .object({
    t: z.string().min(1).describe('The word; never empty, no whitespace'),
    x: z.number().min(0).max(1).describe('Left edge / page width'),
    y: z.number().min(0).max(1).describe('Top edge / page height'),
    w: z.number().min(0).max(1).describe('Width / page width'),
    h: z.number().min(0).max(1).describe('Height / page height'),
    c: z.number().min(0).max(1).optional().describe('OCR confidence; absent for the text layer'),
    d: z
      .enum(['rtl', 'ltr'])
      .optional()
      .describe('Direction of the word script (OCR only). `text` and `words` are in logical order, also for rtl'),
  })
  .meta({ id: 'WordBox' });
export type WordBox = z.infer<typeof WordBox>;

/**
 * Text of one page (T3.23). `text` is `words[].t` joined in order with " " inside a line and "\n" where a new
 * line starts, so the i-th word starts after the i-th separator: a match found in `text` maps to word boxes.
 * A page without text (a scan before OCR) has `text: ""` and `words: []`.
 */
export const PageText = z
  .object({
    pageNo: z.number().int().min(1),
    text: z.string(),
    words: z.array(WordBox),
    confidence: z.number().min(0).max(1).nullable().describe('Mean OCR confidence; null for the text layer'),
    source: z.enum(['text_layer', 'ocr']),
    dir: z.enum(['rtl', 'ltr']).optional().describe('Dominant direction of the page text (OCR only); render rtl pages with dir="rtl"'),
    language: z.string().nullable().optional().describe('Tesseract language spec used for OCR (`eng`, `ara+eng`); null for the text layer'),
    truncated: z.boolean().describe('The page hit the extraction caps (10 000 words / 100 000 characters)'),
  })
  .meta({ id: 'PageText' });
export type PageText = z.infer<typeof PageText>;
