import { pageImageUrl, type PageWord } from '@dms/api-client';
import { useContentView } from './redaction/RedactionContext';
import { cx } from '@dms/ui';
import {
  CSS_PX_PER_PT,
  DEFAULT_PAGE_SIZE,
  currentPageAt,
  displaySize,
  layoutPages,
  normToPixel,
  scrollTopFor,
  sizeFromPoints,
  visibleRange,
  type Rotation,
  type Size,
} from '@dms/viewer-core';
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { AnnotationLayer } from './annotations/AnnotationLayer';
import { HitLayer, WordLayer, type PageHit } from './PageLayers';
import type { PdfDocument } from './pdf/pdfjs';
import { usePageText } from './text';

/** Where pages come from: pdf.js (PDF originals), server page images (scans, fallback), or not known yet. */
export type PageSource = { kind: 'pdf'; doc: PdfDocument } | { kind: 'image' } | { kind: 'loading' };

export interface PagesPaneHandle {
  /** Scrolls so `page` is at the top (or the normalised box `focus` is a third down the viewport). */
  scrollToPage: (page: number, focus?: { x: number; y: number; w: number; h: number }) => void;
}

export interface PagesPaneProps {
  ref?: Ref<PagesPaneHandle>;
  documentId: string;
  documentName: string;
  versionNo: number;
  pageCount: number;
  source: PageSource;
  zoom: number;
  rotation: Rotation;
  sizeOf: (page: number) => Size;
  onPageSize: (page: number, size: Size) => void;
  onCurrentPage: (page: number) => void;
  onWidth: (width: number) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  /** Show the selectable word overlay (and fetch page text for rendered pages). */
  withText: boolean;
  hitsByPage: ReadonlyMap<number, PageHit[]>;
  activeHit: number;
  /** Pages rendered above and below the viewport. */
  buffer?: number;
}

const GAP = 16;
const PADDING = 16;

/** Renders one PDF page into a canvas (offscreen first, so a zoom change never flashes a blank page). */
const PdfCanvas = memo(function PdfCanvas({
  doc,
  page,
  zoom,
  width,
  height,
  label,
  onPageSize,
}: {
  doc: PdfDocument;
  page: number;
  zoom: number;
  width: number;
  height: number;
  label: string;
  onPageSize: (page: number, size: Size) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [rendered, setRendered] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let task: { cancel: () => void; promise: Promise<unknown> } | null = null;
    void (async () => {
      try {
        const p = await doc.getPage(page);
        if (cancelled) return;
        const base = p.getViewport({ scale: 1 });
        onPageSize(page, sizeFromPoints(base.width, base.height));
        const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
        const viewport = p.getViewport({ scale: zoom * CSS_PX_PER_PT * dpr });
        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.floor(viewport.width));
        off.height = Math.max(1, Math.floor(viewport.height));
        task = p.render({ canvas: off, viewport });
        await task.promise;
        const target = ref.current;
        if (cancelled || !target) return;
        target.width = off.width;
        target.height = off.height;
        target.getContext('2d')?.drawImage(off, 0, 0);
        setRendered(true);
      } catch (e) {
        if (!cancelled && (e as { name?: string })?.name !== 'RenderingCancelledException') setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, zoom, onPageSize]);

  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={label}
      data-rendered={rendered ? 'true' : undefined}
      data-failed={failed ? 'true' : undefined}
      className="absolute inset-0 bg-surface"
      style={{ width, height }}
    />
  );
});

/** Server-rendered page image (scans, non-PDF originals, or the fallback when pdf.js is unavailable). */
function PageImage({
  documentId,
  versionNo,
  page,
  zoom,
  width,
  height,
  label,
  onPageSize,
}: {
  documentId: string;
  versionNo: number;
  page: number;
  zoom: number;
  width: number;
  height: number;
  label: string;
  onPageSize: (page: number, size: Size) => void;
}) {
  const { variant } = useContentView();
  return (
    <img
      src={pageImageUrl(documentId, page, { size: zoom > 1.5 ? 'zoom' : 'view', version: versionNo, variant })}
      alt={label}
      decoding="async"
      fetchPriority={page === 1 ? 'high' : 'auto'}
      data-rendered="true"
      onLoad={(e) => {
        const img = e.currentTarget;
        if (img.naturalWidth && img.naturalHeight) {
          onPageSize(page, { width: DEFAULT_PAGE_SIZE.width, height: (DEFAULT_PAGE_SIZE.width * img.naturalHeight) / img.naturalWidth });
        }
      }}
      className="absolute inset-0 max-w-none"
      style={{ width, height }}
    />
  );
}

function PageText({ documentId, versionNo, page, width, height }: { documentId: string; versionNo: number; page: number; width: number; height: number }) {
  const text = usePageText(documentId, versionNo, page, true);
  const words = useMemo(() => (text.data?.words ?? []).filter((w: PageWord) => w.t.trim() !== ''), [text.data]);
  if (words.length === 0) return null;
  return <WordLayer words={words} width={width} height={height} />;
}

/**
 * The page column of the viewer (T3.40): a virtualised vertical list. Only the pages intersecting the viewport,
 * plus `buffer` on each side, are in the DOM; the others are just height in the layout (`viewer-core`
 * `layoutPages` / `visibleRange`), so scrolling a 120-page document keeps ~3 canvases alive. PDF pages render with
 * pdf.js; other documents use the server page images. Each rendered page can carry the word overlay (selectable
 * text) and find-in-document highlights.
 */
export function PagesPane({
  ref,
  documentId,
  documentName,
  versionNo,
  pageCount,
  source,
  zoom,
  rotation,
  sizeOf,
  onPageSize,
  onCurrentPage,
  onWidth,
  onKeyDown,
  withText,
  hitsByPage,
  activeHit,
  buffer = 1,
}: PagesPaneProps) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 800, width: 0 });
  const frame = useRef(0);

  const layout = useMemo(() => layoutPages(pageCount, sizeOf, zoom, rotation, GAP, PADDING), [pageCount, sizeOf, zoom, rotation]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const update = () => {
      setViewport({ top: el.scrollTop, height: el.clientHeight || 800, width: el.clientWidth });
      onWidth(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onWidth]);

  const onScroll = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = scroller.current;
      if (!el) return;
      setViewport((v) => (v.top === el.scrollTop && v.height === el.clientHeight ? v : { ...v, top: el.scrollTop, height: el.clientHeight || v.height }));
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // Keep the reading position when the layout changes (zoom, rotation, real page sizes arriving).
  const anchor = useRef<{ page: number; offset: number } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (el && a) {
      const slot = layout.slots[a.page - 1];
      if (slot) {
        const top = slot.top + a.offset * slot.height;
        if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
      }
    }
  }, [layout]);

  const current = currentPageAt(layout, viewport.top, viewport.height);
  useEffect(() => {
    const slot = layout.slots[current - 1];
    if (slot) anchor.current = { page: current, offset: (viewport.top - slot.top) / Math.max(1, slot.height) };
    onCurrentPage(current);
  }, [current, viewport.top, layout, onCurrentPage]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToPage(page, focus) {
        const el = scroller.current;
        const l = layoutRef.current;
        if (!el) return;
        let top = scrollTopFor(l, page);
        const slot = l.slots[page - 1];
        if (focus && slot) {
          const px = normToPixel(focus, sizeOf(page), zoom, rotation);
          top = Math.max(0, slot.top + px.y - el.clientHeight / 3);
          // Horizontal: bring the hit into view when zoomed wider than the pane.
          const left = (Math.max(el.clientWidth, l.maxWidth + 48) - slot.width) / 2 + px.x;
          if (left < el.scrollLeft || left + px.w > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.max(0, left - el.clientWidth / 3);
        }
        el.scrollTop = top;
        anchor.current = slot ? { page, offset: (top - slot.top) / Math.max(1, slot.height) } : null;
        setViewport((v) => ({ ...v, top: el.scrollTop }));
      },
    }),
    [sizeOf, zoom, rotation],
  );

  const range = visibleRange(layout, viewport.top, viewport.height, buffer);
  const pages: number[] = [];
  if (range) for (let p = range[0]; p <= range[1]; p++) pages.push(p);
  const contentWidth = layout.maxWidth + 48;

  return (
    // The scrollable page area is focusable so PgUp/PgDn/Home/End and +/- work from the keyboard (axe:
    // scrollable-region-focusable).
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={scroller}
      role="region"
      aria-label={t('viewer.pagesOf', { name: documentName })}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      dir="ltr" className="flex-1 min-w-0 overflow-auto bg-canvas outline-none focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-[-2px]"
      data-testid="page-scroller"
      data-render-mode={source.kind}
      data-version={versionNo}
      data-rendered-pages={pages.join(',')}
    >
      <div className="relative" style={{ height: layout.totalHeight, width: '100%', minWidth: contentWidth }}>
        {pages.map((n) => {
          const slot = layout.slots[n - 1]!;
          const unrotated = displaySize(sizeOf(n), zoom, 0);
          const label = t('viewer.pageAlt', { page: n, count: pageCount, name: documentName });
          const hits = hitsByPage.get(n) ?? [];
          return (
            <div
              key={n}
              data-page={n}
              className="absolute bg-surface border border-subtle shadow-sm"
              style={{ top: slot.top, left: `calc(50% - ${slot.width / 2}px)`, width: slot.width, height: slot.height }}
            >
              <div
                // eslint-disable-next-line dms/logical-css -- page geometry is physical (the page image is never mirrored)
                className={cx('absolute left-1/2 top-1/2 select-text', source.kind === 'loading' && 'animate-pulse')}
                style={{ width: unrotated.width, height: unrotated.height, transform: `translate(-50%, -50%) rotate(${rotation}deg)` }}
              >
                {source.kind === 'pdf' ? (
                  <PdfCanvas doc={source.doc} page={n} zoom={zoom} width={unrotated.width} height={unrotated.height} label={label} onPageSize={onPageSize} />
                ) : source.kind === 'image' ? (
                  <PageImage
                    documentId={documentId}
                    versionNo={versionNo}
                    page={n}
                    zoom={zoom}
                    width={unrotated.width}
                    height={unrotated.height}
                    label={label}
                    onPageSize={onPageSize}
                  />
                ) : (
                  <span className="sr-only">{label}</span>
                )}
                {withText && source.kind !== 'loading' && (
                  <PageText documentId={documentId} versionNo={versionNo} page={n} width={unrotated.width} height={unrotated.height} />
                )}
                <HitLayer hits={hits} activeHit={activeHit} width={unrotated.width} height={unrotated.height} />
                <AnnotationLayer
                  documentId={documentId}
                  versionNo={versionNo}
                  page={n}
                  width={unrotated.width}
                  height={unrotated.height}
                  size={sizeOf(n)}
                  zoom={zoom}
                  rotation={rotation}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
