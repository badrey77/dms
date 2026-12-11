/**
 * pdf.js, loaded on demand (its own chunk; the viewer chunk itself is lazy, UI plan §1.2 bundle budget).
 *
 * The worker is bundled by Vite (`?worker`: emitted as a hashed `.js` asset, so no `.mjs` MIME type is needed on
 * the static server) and handed to pdf.js as a port. Standard fonts, CMaps, ICC profiles and the wasm decoders (JPX, JBIG2) are
 * copied to `/pdfjs/` by the `dms-pdfjs-assets` plugin in vite.config.ts.
 */
import type * as PdfJs from 'pdfjs-dist';

export type PdfJsModule = typeof PdfJs;
export type PdfDocument = PdfJs.PDFDocumentProxy;
export type PdfPage = PdfJs.PDFPageProxy;

/** Served by the `dms-pdfjs-assets` Vite plugin (dev middleware and build output). */
export const PDFJS_ASSETS = '/pdfjs/';

let loading: Promise<PdfJsModule> | null = null;

export function loadPdfjs(): Promise<PdfJsModule> {
  loading ??= (async () => {
    const [pdfjs, { default: PdfWorker }] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?worker')]);
    pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();
    return pdfjs;
  })().catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}

/**
 * Opens a PDF by URL with range requests: pdf.js asks for the size and the first chunk, then fetches only the
 * byte ranges a page needs (`disableAutoFetch`, `disableStream`), so page 1 of a 120-page file shows without
 * downloading the whole file. Cookies go only to our own origin (the API answers 302 to a presigned URL; the
 * bucket's CORS must expose Accept-Ranges, Content-Range and Content-Length).
 */
export async function openPdf(url: string): Promise<{ doc: PdfDocument; destroy: () => void }> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    url,
    withCredentials: false,
    rangeChunkSize: 64 * 1024,
    disableAutoFetch: true,
    disableStream: true,
    standardFontDataUrl: `${PDFJS_ASSETS}standard_fonts/`,
    cMapUrl: `${PDFJS_ASSETS}cmaps/`,
    wasmUrl: `${PDFJS_ASSETS}wasm/`,
    iccUrl: `${PDFJS_ASSETS}iccs/`,
  });
  const doc = await task.promise;
  return { doc, destroy: () => void task.destroy() };
}
