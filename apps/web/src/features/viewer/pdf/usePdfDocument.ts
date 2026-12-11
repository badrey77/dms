import { useEffect, useState } from 'react';
import { openPdf, type PdfDocument } from './pdfjs';

export type PdfState = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; doc: PdfDocument } | { status: 'error'; error: unknown };

/**
 * Opens `url` with pdf.js while `enabled`; destroys the document (worker transport, caches) on change or unmount.
 * Failure (pdf.js not loadable, network, a broken file) is reported so the viewer can fall back to page images.
 */
export function usePdfDocument(url: string, enabled: boolean): PdfState {
  const [state, setState] = useState<PdfState>({ status: enabled ? 'loading' : 'idle' });
  useEffect(() => {
    if (!enabled) {
      setState({ status: 'idle' });
      return;
    }
    let cancelled = false;
    let destroy: (() => void) | null = null;
    setState({ status: 'loading' });
    openPdf(url).then(
      (opened) => {
        if (cancelled) return opened.destroy();
        destroy = opened.destroy;
        setState({ status: 'ready', doc: opened.doc });
      },
      (error: unknown) => {
        if (!cancelled) setState({ status: 'error', error });
      },
    );
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [url, enabled]);
  return state;
}
