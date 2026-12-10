/**
 * Content read API (PIPE, Phase 1 T1.28). Contract stubs (T0.24; D-15, MASTER_PLAN §3.5).
 * Every route loads the document through `DocumentAccessService` (404 without READ_META).
 *
 *   GET /api/v1/documents/{id}/pages/{n}?version=&size=thumb|view|zoom
 *       -> 200 image/webp, streamed, `Cache-Control: private`, view audited
 *   GET /api/v1/documents/{id}/thumbnail?version=      -> 200 image/webp
 *   GET /api/v1/documents/{id}/content?version=&disposition=inline|attachment
 *       -> 302 to a presigned URL (60 s); DOWNLOAD right; audited
 *   GET /api/v1/documents/{id}/renditions?version=     -> 200 RenditionList
 *   GET /api/v1/documents/{id}/pages/{n}/text?version= -> 200 PageText (text layer: Phase 3)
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

export const DocumentIdParam = z.object({ id: z.string().uuid() });

export const PageParams = z.object({
  id: z.string().uuid(),
  n: z.coerce.number().int().min(1).describe('1-based page number'),
});

export const GetPageQuery = z.object({
  version: VersionNo.optional().describe('Version number; default current'),
  size: PagePreset.default('view'),
});
export type GetPageQuery = z.infer<typeof GetPageQuery>;

export const GetThumbnailQuery = z.object({
  version: VersionNo.optional(),
});

export const GetContentQuery = z.object({
  version: VersionNo.optional(),
  disposition: z.enum(['inline', 'attachment']).default('attachment'),
});
export type GetContentQuery = z.infer<typeof GetContentQuery>;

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

export const RenditionList = z
  .object({
    items: z.array(Rendition),
  })
  .meta({ id: 'RenditionList' });
export type RenditionList = z.infer<typeof RenditionList>;

/** Word box in page-relative coordinates (0..1) with confidence (MASTER_PLAN §3.5). */
export const WordBox = z.object({
  t: z.string(),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  c: z.number().min(0).max(1).optional(),
});

export const PageText = z
  .object({
    pageNo: z.number().int().min(1),
    text: z.string(),
    words: z.array(WordBox),
    confidence: z.number().min(0).max(1).nullable(),
    source: z.enum(['text_layer', 'ocr']),
  })
  .meta({ id: 'PageText' });
export type PageText = z.infer<typeof PageText>;
