import { unzipSync } from 'fflate';
import { AppError } from '../platform/errors.js';

/** Hard cap on what a ZIP may expand to (zip-bomb guard); per-file limits come from the tenant quota. */
export const MAX_ZIP_EXPANDED_BYTES = 2 * 1024 ** 3;

/** Entry names of a ZIP without inflating anything. Directories and macOS resource forks are left out. */
export function listZip(data: Uint8Array): Map<string, number> {
  const out = new Map<string, number>();
  try {
    unzipSync(data, {
      filter: (f) => {
        if (!f.name.endsWith('/') && !f.name.startsWith('__MACOSX/')) out.set(normalizeZipName(f.name), f.originalSize);
        return false;
      },
    });
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', `The archive is not a readable ZIP file: ${(e as Error).message}`);
  }
  return out;
}

/** Inflates the entries in `names` (normalized names). */
export function readZip(data: Uint8Array, names: ReadonlySet<string>): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const files = unzipSync(data, { filter: (f) => names.has(normalizeZipName(f.name)) });
  for (const [name, bytes] of Object.entries(files)) out.set(normalizeZipName(name), bytes);
  return out;
}

/** `./a\\b.pdf` and `a/b.pdf` are the same entry; names compare case-sensitively like the files themselves. */
export function normalizeZipName(name: string): string {
  return name.replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}
