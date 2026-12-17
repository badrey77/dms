/**
 * Magic-byte type detection for the `scan` stage (D-04). The declared content type is a hint only: the bytes decide.
 * Allowlist: PDF, TIFF, JPEG, PNG (rendered by the sidecar) and, since T8.22, the convertible types Gotenberg turns
 * into a PDF rendition: Office (docx, xlsx, pptx, odt), HTML and `.eml`. Those have no single magic number, so
 * the extension must agree with a content check: OOXML/ODF are ZIP containers whose first entries name the format,
 * HTML must open with a doctype or `<html`, and an e-mail must start with RFC 5322 header lines.
 *
 * For PNG and JPEG the header dimensions are checked against a pixel cap here, so a decompression bomb is
 * refused before any parser decodes it (the sidecar checks again, including TIFF pages).
 */

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const ODT = 'application/vnd.oasis.opendocument.text';
export const HTML = 'text/html';
export const EML = 'message/rfc822';

/** Types Gotenberg converts to PDF in `normalize` (T8.22). */
export const CONVERTIBLE_MIMES = [DOCX, XLSX, PPTX, ODT, HTML, EML] as const;
export type ConvertibleMime = (typeof CONVERTIBLE_MIMES)[number];

export type AllowedMime =
  | 'application/pdf'
  | 'image/tiff'
  | 'image/jpeg'
  | 'image/png'
  | ConvertibleMime;

export const PHASE1_ALLOWLIST: readonly AllowedMime[] = [
  'application/pdf',
  'image/tiff',
  'image/jpeg',
  'image/png',
  ...CONVERTIBLE_MIMES,
];

export function isConvertible(mime: string): mime is ConvertibleMime {
  return (CONVERTIBLE_MIMES as readonly string[]).includes(mime);
}

const EXTENSIONS: Record<ConvertibleMime, readonly string[]> = {
  [DOCX]: ['docx'],
  [XLSX]: ['xlsx'],
  [PPTX]: ['pptx'],
  [ODT]: ['odt'],
  [HTML]: ['html', 'htm'],
  [EML]: ['eml'],
};

const extOf = (filename: string | undefined) => filename?.split('.').pop()?.toLowerCase() ?? '';

/** Default decoded-image cap: same as the sidecar (`IMAGING_MAX_IMAGE_PIXELS`) and Pillow's default. */
export const MAX_IMAGE_PIXELS = 178_956_970;

export type SniffResult =
  | { ok: true; mime: AllowedMime; width?: number; height?: number }
  | { ok: false; reason: 'unsupported'; detected: string }
  | { ok: false; reason: 'too_many_pixels'; detected: AllowedMime; width: number; height: number };

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

/** Names of common non-allowlisted formats, for error messages and audit only. */
function describe(head: Uint8Array): string {
  if (starts(head, [0x50, 0x4b, 0x03, 0x04])) return 'application/zip';
  if (starts(head, [0x4d, 0x5a])) return 'application/x-msdownload';
  if (starts(head, [0x7f, 0x45, 0x4c, 0x46])) return 'application/x-elf';
  if (starts(head, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (starts(head, [0x1f, 0x8b])) return 'application/gzip';
  if (starts(head, [0xd0, 0xcf, 0x11, 0xe0])) return 'application/x-ole-storage';
  return 'application/octet-stream';
}

/** `head` should hold the first 64 KiB (enough for JPEG SOF after typical EXIF). */
export function sniff(
  head: Uint8Array,
  maxPixels = MAX_IMAGE_PIXELS,
  opts: { filename?: string } = {},
): SniffResult {
  let mime: AllowedMime | undefined;
  let dims: { width: number; height: number } | undefined;
  // PDF: readers tolerate junk before %PDF- (polyglots); we only accept the header at offset 0.
  const pdfAt = indexOf(head.subarray(0, 1024), [0x25, 0x50, 0x44, 0x46, 0x2d]);
  if (pdfAt === 0) mime = 'application/pdf';
  else if (starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    mime = 'image/png';
    if (head.length >= 24 && starts(head, [0x49, 0x48, 0x44, 0x52], 12)) {
      const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
      dims = { width: v.getUint32(16), height: v.getUint32(20) };
    }
  } else if (starts(head, [0xff, 0xd8, 0xff])) {
    mime = 'image/jpeg';
    dims = jpegSize(head);
  } else if (starts(head, [0x49, 0x49, 0x2a, 0x00]) || starts(head, [0x4d, 0x4d, 0x00, 0x2a])) {
    mime = 'image/tiff';
  }
  if (!mime) {
    const convertible = sniffConvertible(head, opts.filename);
    if (convertible) return { ok: true, mime: convertible };
  }
  if (!mime)
    return {
      ok: false,
      reason: 'unsupported',
      detected: pdfAt > 0 ? 'application/pdf (offset header)' : describe(head),
    };
  if (dims && dims.width * dims.height > maxPixels)
    return { ok: false, reason: 'too_many_pixels', detected: mime, ...dims };
  return { ok: true, mime, ...(dims ?? {}) };
}

const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');

/** Office/ODF/HTML/e-mail: content check plus a matching extension (a renamed file is refused). */
function sniffConvertible(head: Uint8Array, filename: string | undefined): ConvertibleMime | undefined {
  const ext = extOf(filename);
  const text = latin1(head.subarray(0, 65536));
  let mime: ConvertibleMime | undefined;
  if (starts(head, [0x50, 0x4b, 0x03, 0x04])) {
    // ZIP: local file header names appear in clear, in order. OOXML starts with [Content_Types].xml.
    if (text.includes('[Content_Types].xml')) {
      if (text.includes('word/')) mime = DOCX;
      else if (text.includes('xl/')) mime = XLSX;
      else if (text.includes('ppt/')) mime = PPTX;
    } else if (text.slice(30, 38) === 'mimetype' && text.slice(38, 38 + ODT.length) === ODT) {
      mime = ODT;
    }
  } else if (/^(\uFEFF|\s)*(<!doctype\s+html|<html[\s>])/i.test(text.slice(0, 512))) {
    mime = HTML;
  } else if (/^(?:[!-9;-~]+:[^\r\n]*\r?\n(?:[ \t][^\r\n]*\r?\n)*){2,}/.test(text) && /^(from|received|mime-version|return-path|date|message-id|subject|to):/im.test(text.slice(0, 2048))) {
    mime = EML;
  }
  return mime && EXTENSIONS[mime].includes(ext) ? mime : undefined;
}

function indexOf(hay: Uint8Array, needle: number[]): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Width/height from the first SOFn marker, if it lies within `head`. */
function jpegSize(head: Uint8Array): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 9 < head.length) {
    if (head[i] !== 0xff) return undefined;
    const marker = head[i + 1]!;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = (head[i + 2]! << 8) | head[i + 3]!;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = (head[i + 5]! << 8) | head[i + 6]!;
      const width = (head[i + 7]! << 8) | head[i + 8]!;
      return { width, height };
    }
    i += 2 + len;
  }
  return undefined;
}
