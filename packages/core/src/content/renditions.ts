import { createHash } from 'node:crypto';
import { PAGE_PRESETS, type PagePreset, type RenditionKind } from '@dms/contracts';

/** Bump when the rendering parameters change meaning (new rows, old ones stay valid for their hash). */
export const RENDER_PARAMS_VERSION = 1;

/** Rendition kind for a page preset: `thumb` → `thumbnail`, `view`/`zoom` → `page_image` (D-15). */
export function kindForPreset(
  preset: PagePreset,
): Extract<RenditionKind, 'thumbnail' | 'page_image'> {
  return preset === 'thumb' ? 'thumbnail' : 'page_image';
}

/** Stable hash of the generation parameters; part of the rendition identity (D-15). */
export function paramsHash(params: Record<string, unknown>): string {
  return createHash('sha256').update(stableJson(params)).digest('hex').slice(0, 32);
}

export function pagePresetParamsHash(preset: PagePreset): string {
  return paramsHash({
    v: RENDER_PARAMS_VERSION,
    format: 'webp',
    preset,
    spec: PAGE_PRESETS[preset],
  });
}

export const NORMALIZED_PDF_PARAMS_HASH = paramsHash({
  v: RENDER_PARAMS_VERSION,
  kind: 'normalized_pdf',
});

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const WEBP = 'image/webp';

/** Originals the sidecar reads directly; every other accepted type (Office, HTML, e-mail) is converted to a `normalized_pdf` first. */
export const NATIVE_MIMES: ReadonlySet<string> = new Set(['application/pdf', 'image/tiff', 'image/jpeg', 'image/png']);
export const PDF = 'application/pdf';
export const TEXT_PLAIN = 'text/plain; charset=utf-8';
export const JSON_UTF8 = 'application/json';

/** Version of the stored text-layer format (`ocr_text` / `ocr_words` blobs, T3.21). */
export const TEXT_LAYER_FORMAT_VERSION = 1;

/** Identity of a page's text-layer renditions: `ocr_text` and `ocr_words` share it (the kind differs). */
/** Version of the stored OCR format (`ocr_text` / `ocr_words` blobs produced by `/ocr`, T8.21). */
export const OCR_FORMAT_VERSION = 1;

/** Identity of a page's OCR renditions; distinct from the text layer's so a scan keeps both rows ("extracted, empty" then OCR). */
export const OCR_PARAMS_HASH = paramsHash({ v: OCR_FORMAT_VERSION, source: 'ocr' });
export const OCR_PRODUCED_BY = 'imaging/ocr';

export const TEXT_LAYER_PARAMS_HASH = paramsHash({
  v: TEXT_LAYER_FORMAT_VERSION,
  source: 'text_layer',
});

// ---- Redacted copies (Phase 11): identities per revision, so `Redacted r2` never overwrites `Redacted r1` ----

export const REDACTION_FORMAT_VERSION = 1;
export const REDACTION_PRODUCED_BY = 'imaging/redact';

export function redactedPdfParamsHash(revision: number): string {
  return paramsHash({ v: REDACTION_FORMAT_VERSION, kind: 'redacted_pdf', revision });
}

/** Page images and thumbnails of a redacted copy: the preset's identity plus the revision. */
export function redactedImageParamsHash(revision: number, preset: PagePreset): string {
  return paramsHash({ v: RENDER_PARAMS_VERSION, format: 'webp', preset, spec: PAGE_PRESETS[preset], redaction: revision });
}

/** `ocr_text` / `ocr_words` of a redacted copy (what the Text view and search read for callers without VIEW_UNREDACTED). */
export function redactedOcrParamsHash(revision: number): string {
  return paramsHash({ v: OCR_FORMAT_VERSION, source: 'ocr', redaction: revision });
}
