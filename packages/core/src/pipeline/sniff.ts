/**
 * Magic-byte type detection for the `scan` stage (D-04). The declared content type and the file extension are
 * hints only: the bytes decide. Phase 1 allowlist: PDF, TIFF, JPEG, PNG.
 *
 * For PNG and JPEG the header dimensions are checked against a pixel cap here, so a decompression bomb is
 * refused before any parser decodes it (the sidecar checks again, including TIFF pages).
 */

export type AllowedMime = 'application/pdf' | 'image/tiff' | 'image/jpeg' | 'image/png';

export const PHASE1_ALLOWLIST: readonly AllowedMime[] = [
  'application/pdf',
  'image/tiff',
  'image/jpeg',
  'image/png',
];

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
export function sniff(head: Uint8Array, maxPixels = MAX_IMAGE_PIXELS): SniffResult {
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
