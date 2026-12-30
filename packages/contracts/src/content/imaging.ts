/**
 * Imaging sidecar wire contract (D-26, T1.27): `services/imaging`, called by the worker (`normalize`) and the API
 * (on-demand page renditions). The sidecar is tenant-agnostic: it receives object keys under `tenants/<uuid>/`,
 * reads the source from S3 and writes its outputs content-addressed under `output.keyPrefix`:
 * `<keyPrefix>/sha256/ab/cd/<sha256>` (the same layout as `@dms/storage` `TenantKeys.blob`).
 *
 * The committed JSON Schemas in `services/imaging/src/dms_imaging/schemas/` are the contract; the Pydantic
 * models are checked against them (schema drift), and `imaging.test.ts` checks these Zod shapes against them.
 */
import { z } from 'zod';

const OBJECT_KEY_RE = /^([a-z0-9][a-z0-9._/-]*\/)?tenants\/[0-9a-f-]{36}\/[^\s]+$/;
const TENANT_PREFIX_RE = /^([a-z0-9][a-z0-9._/-]*\/)?tenants\/[0-9a-f-]{36}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]+[a-z0-9]$/;

export const ImagingObjectRef = z.object({
  bucket: z.string().min(3).max(63).regex(BUCKET_RE),
  key: z.string().min(1).max(1024).regex(OBJECT_KEY_RE),
});
export type ImagingObjectRef = z.infer<typeof ImagingObjectRef>;

/** Where outputs go: a bucket and a tenant root (`[<volume prefix>/]tenants/<tenantId>`). */
export const ImagingOutput = z.object({
  bucket: z.string().min(3).max(63).regex(BUCKET_RE),
  keyPrefix: z.string().min(1).max(1024).regex(TENANT_PREFIX_RE),
});
export type ImagingOutput = z.infer<typeof ImagingOutput>;

export const ImagingEngine = z.object({ name: z.string(), version: z.string() });
export type ImagingEngine = z.infer<typeof ImagingEngine>;

export const ImagingFormat = z.enum(['pdf', 'tiff', 'jpeg', 'png']);
export type ImagingFormat = z.infer<typeof ImagingFormat>;

export const InspectRequest = z.object({ source: ImagingObjectRef });
export type InspectRequest = z.infer<typeof InspectRequest>;

export const InspectedPage = z.object({
  pageNo: z.number().int().min(1),
  widthPt: z.number().positive(),
  heightPt: z.number().positive(),
});

export const InspectResponse = z.object({
  format: ImagingFormat,
  pageCount: z.number().int().min(0),
  pages: z.array(InspectedPage),
  engine: ImagingEngine,
});
export type InspectResponse = z.infer<typeof InspectResponse>;

export const RenderRequest = z.object({
  source: ImagingObjectRef,
  /** 1-based page numbers; omitted = all pages (bounded by the sidecar's caps). */
  pages: z.array(z.number().int().min(1)).max(5000).nullable().optional(),
  preset: z.enum(['thumb', 'view', 'zoom']),
  format: z.literal('webp').default('webp'),
  output: ImagingOutput,
});
export type RenderRequest = z.input<typeof RenderRequest>;

export const RenderedPage = z.object({
  pageNo: z.number().int().min(1),
  key: z.string().regex(OBJECT_KEY_RE),
  widthPx: z.number().int().min(1),
  heightPx: z.number().int().min(1),
  bytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RenderedPage = z.infer<typeof RenderedPage>;

export const RenderResponse = z.object({
  pageCount: z.number().int().min(0),
  pages: z.array(RenderedPage),
  engine: ImagingEngine,
});
export type RenderResponse = z.infer<typeof RenderResponse>;

/** Images (JPEG, PNG, multi-page TIFF) to one PDF; JPEG is embedded without re-encoding. */
export const ToPdfRequest = z.object({ source: ImagingObjectRef, output: ImagingOutput });
export type ToPdfRequest = z.infer<typeof ToPdfRequest>;

export const ToPdfResponse = z.object({
  key: z.string().regex(OBJECT_KEY_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  pageCount: z.number().int().min(1),
  engine: ImagingEngine,
});
export type ToPdfResponse = z.infer<typeof ToPdfResponse>;

/** The embedded text layer of pages (T3.20); raster pages answer `hasTextLayer: false` (OCR is Phase 8). */
export const TextLayerRequest = z.object({
  source: ImagingObjectRef,
  /** 1-based page numbers; omitted = all pages (at most `IMAGING_MAX_TEXT_PAGES_PER_REQUEST`, 200). */
  pages: z.array(z.number().int().min(1)).max(5000).nullable().optional(),
});
export type TextLayerRequest = z.infer<typeof TextLayerRequest>;

const Unit = z.number().min(0).max(1);

/** A word: top-left corner `x`,`y` and size `w`,`h` as fractions of the displayed page (origin top-left, rotation applied). */
export const TextLayerWord = z.object({
  t: z.string().min(1),
  x: Unit,
  y: Unit,
  w: Unit,
  h: Unit,
  /** Only for pages with right-to-left text. */
  d: z.enum(['rtl', 'ltr']).optional(),
});
export type TextLayerWord = z.infer<typeof TextLayerWord>;

export const TextLayerPage = z.object({
  pageNo: z.number().int().min(1),
  hasTextLayer: z.boolean(),
  /** `words[].t` joined in order: " " within a line, "\n" where a new line starts. */
  text: z.string(),
  words: z.array(TextLayerWord),
  truncated: z.boolean(),
  /** Dominant direction; only for pages with right-to-left text. */
  dir: z.enum(['rtl', 'ltr']).optional(),
});
export type TextLayerPage = z.infer<typeof TextLayerPage>;

export const TextLayerResponse = z.object({
  format: ImagingFormat,
  pageCount: z.number().int().min(0),
  pages: z.array(TextLayerPage),
  engine: ImagingEngine,
});
export type TextLayerResponse = z.infer<typeof TextLayerResponse>;

const LanguageSpec = z
  .string()
  .min(3)
  .max(40)
  .regex(/^(auto|[a-z]{3}(_[a-z]+)?(\+[a-z]{3}(_[a-z]+)?)*)$/);
const Direction = z.enum(['rtl', 'ltr']);
export type ImagingDirection = z.infer<typeof Direction>;

/** Deskew + despeckle (+ OSD rotation when `rotate`) of a raster source or image-only PDF; one cleaned PDF out (T8.20). */
export const CleanupRequest = z.object({
  source: ImagingObjectRef,
  deskew: z.boolean().optional(),
  despeckle: z.boolean().optional(),
  rotate: z.boolean().optional(),
  output: ImagingOutput,
});
export type CleanupRequest = z.infer<typeof CleanupRequest>;

export const CleanedPage = z.object({
  pageNo: z.number().int().min(1),
  /** Degrees counter-clockwise the content was rotated to straighten it. */
  deskewDeg: z.number(),
  rotatedDeg: z.number().int().min(0).max(270),
  despeckled: z.boolean(),
});

export const CleanupResponse = z.object({
  key: z.string().min(1).max(1024).regex(OBJECT_KEY_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  pageCount: z.number().int().min(1),
  pages: z.array(CleanedPage),
  engine: ImagingEngine,
});
export type CleanupResponse = z.infer<typeof CleanupResponse>;

/**
 * OCR (T8.20, T8.24): `languages` is a tesseract spec (`eng`, `ara`, `ara+eng`) or `auto` (OSD script detection per
 * page: Arabic script -> `ara+eng`, else `defaultLanguage`).
 */
export const OcrRequest = z.object({
  source: ImagingObjectRef,
  pages: z.array(z.number().int().min(1)).max(5000).nullable().optional(),
  languages: LanguageSpec.optional(),
  defaultLanguage: LanguageSpec.optional(),
  autoRotate: z.boolean().optional(),
  searchablePdf: z.boolean().optional(),
  output: ImagingOutput.nullable().optional(),
});
export type OcrRequest = z.infer<typeof OcrRequest>;

/** A word in logical order; `c` is the confidence (0..1) and `d` the direction of its script. */
export const OcrWord = z.object({ t: z.string().min(1), x: Unit, y: Unit, w: Unit, h: Unit, c: Unit, d: Direction });
export type OcrWord = z.infer<typeof OcrWord>;

export const OcrPage = z.object({
  pageNo: z.number().int().min(1),
  /** Words in logical order: " " inside a line, "\n" between lines. */
  text: z.string(),
  words: z.array(OcrWord),
  confidence: z.number().min(0).max(1).nullable(),
  dir: Direction,
  language: z.string(),
  script: z.string().nullable(),
  rotation: z.number().int().min(0).max(270),
  lines: z.number().int().min(0),
  truncated: z.boolean(),
});
export type OcrPage = z.infer<typeof OcrPage>;

export const OcrResponse = z.object({
  format: ImagingFormat,
  pageCount: z.number().int().min(0),
  pages: z.array(OcrPage),
  searchablePdf: z
    .object({
      key: z.string().min(1).max(1024).regex(OBJECT_KEY_RE),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().min(0),
    })
    .nullable(),
  engine: ImagingEngine,
});
export type OcrResponse = z.infer<typeof OcrResponse>;

/** A rectangle to burn, as fractions (0..1) of the displayed page, origin top-left. */
export const RedactBox = z.object({ page: z.number().int().min(1), x: Unit, y: Unit, w: Unit, h: Unit });
export type RedactBox = z.infer<typeof RedactBox>;

/**
 * Redaction burn-in (T11.20): every page is rasterized, the boxes are painted black, the text layer, metadata, annotations and
 * attachments are dropped (the output is an image-only PDF) and the burned raster is OCR'd again. Same language rules as `/ocr`.
 */
export const RedactRequest = z.object({
  source: ImagingObjectRef,
  boxes: z.array(RedactBox).max(5000),
  languages: LanguageSpec.optional(),
  defaultLanguage: LanguageSpec.optional(),
  autoRotate: z.boolean().optional(),
  output: ImagingOutput,
});
export type RedactRequest = z.infer<typeof RedactRequest>;

export const RedactResponse = z.object({
  key: z.string().min(1).max(1024).regex(OBJECT_KEY_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  pageCount: z.number().int().min(1),
  burned: z.array(z.number().int().min(0)),
  pages: z.array(OcrPage),
  engine: ImagingEngine,
});
export type RedactResponse = z.infer<typeof RedactResponse>;

/**
 * Barcodes (T10.21): every 1D/2D code found on the requested pages (default: all, bounded by the sidecar), decoded from a
 * raster of the page. Used for separator sheets and for classification and extraction hints (Phase 9 gap).
 */
export const BarcodesRequest = z.object({
  source: ImagingObjectRef,
  pages: z.array(z.number().int().min(1)).max(5000).nullable().optional(),
});
export type BarcodesRequest = z.infer<typeof BarcodesRequest>;

export const DecodedBarcode = z.object({
  /** Decoded text. */
  text: z.string(),
  /** Symbology as zxing names it: `Code128`, `QRCode`, `EAN13`, `DataMatrix`, ... */
  format: z.string(),
});
export type DecodedBarcode = z.infer<typeof DecodedBarcode>;

export const BarcodePage = z.object({ pageNo: z.number().int().min(1), barcodes: z.array(DecodedBarcode) });

export const BarcodesResponse = z.object({
  format: ImagingFormat,
  pageCount: z.number().int().min(0),
  pages: z.array(BarcodePage),
  engine: ImagingEngine,
});
export type BarcodesResponse = z.infer<typeof BarcodesResponse>;

/** Contract models by committed schema file stem (`<stem>.schema.json`). */
export const IMAGING_CONTRACT = {
  'inspect-request': InspectRequest,
  'inspect-response': InspectResponse,
  'render-request': RenderRequest,
  'render-response': RenderResponse,
  'to-pdf-request': ToPdfRequest,
  'to-pdf-response': ToPdfResponse,
  'text-layer-request': TextLayerRequest,
  'text-layer-response': TextLayerResponse,
  'cleanup-request': CleanupRequest,
  'cleanup-response': CleanupResponse,
  'ocr-request': OcrRequest,
  'ocr-response': OcrResponse,
  'redact-request': RedactRequest,
  'redact-response': RedactResponse,
  'barcodes-request': BarcodesRequest,
  'barcodes-response': BarcodesResponse,
} as const;

