import { pageImageUrl } from '@dms/api-client';
import { Icon, IconButton, cx } from '@dms/ui';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Toolbar } from 'react-aria-components';
import { useTranslation } from 'react-i18next';

/** CSS width of a page at 100% (US Letter / A4 at 96 dpi is ~816 px). */
export const BASE_PAGE_WIDTH = 816;
const DEFAULT_ASPECT = 11 / 8.5;
export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export function nextZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > current + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) ?? ZOOM_STEPS[0]!;
}

/** Page box size for a zoom, aspect (h/w) and rotation (view-only, multiples of 90°). */
export function pageBox(zoom: number, aspect: number, rotation: number) {
  const w = Math.round(BASE_PAGE_WIDTH * zoom);
  const h = Math.round(w * aspect);
  const sideways = rotation % 180 !== 0;
  return { imgW: w, imgH: h, boxW: sideways ? h : w, boxH: sideways ? w : h };
}

export interface PageViewerProps {
  documentId: string;
  documentName: string;
  versionNo: number;
  pageCount: number;
  initialPage: number;
  onPageChange: (page: number) => void;
}

/**
 * Viewer v1 for server-rendered page images (T1.43): virtualized vertical page list (only pages near the
 * viewport load their image), zoom / fit width / rotate (view only), page navigation (buttons, PgUp/PgDn,
 * Home/End) and a thumbnail rail. Images come from `GET /documents/{id}/pages/{n}?size=&version=`.
 */
export function PageViewer({ documentId, documentName, versionNo, pageCount, initialPage, onPageChange }: PageViewerProps) {
  const { t, i18n } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const pageEls = useRef(new Map<number, HTMLElement>());
  const [width, setWidth] = useState(0);
  const [mode, setMode] = useState<'fit' | number>('fit');
  const [rotation, setRotation] = useState(0);
  const [aspects, setAspects] = useState<Record<number, number>>({});
  const [near, setNear] = useState<Set<number>>(() => new Set([1, 2, 3]));
  const [current, setCurrent] = useState(() => Math.min(Math.max(initialPage, 1), pageCount));
  const [showRail, setShowRail] = useState(true);
  const programmatic = useRef(false);

  const zoom = mode === 'fit' ? Math.max(0.25, ((width || BASE_PAGE_WIDTH + 48) - 48) / BASE_PAGE_WIDTH) : mode;
  const preset = zoom > 1.5 ? 'zoom' : 'view';
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(zoom);

  // Track the viewport width (fit width).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Virtualization: only pages intersecting the viewport (plus a margin) render their image.
  useEffect(() => {
    const root = scroller.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) =>
        setNear((prev) => {
          const next = new Set(prev);
          for (const e of entries) {
            const n = Number((e.target as HTMLElement).dataset.page);
            if (e.isIntersecting) next.add(n);
            else next.delete(n);
          }
          return next;
        }),
      { root, rootMargin: '100% 0px' },
    );
    for (const el of pageEls.current.values()) io.observe(el);
    return () => io.disconnect();
  }, [pageCount, documentId, versionNo]);

  const goTo = useCallback(
    (n: number) => {
      const page = Math.min(Math.max(n, 1), pageCount);
      setCurrent(page);
      const el = pageEls.current.get(page);
      const root = scroller.current;
      if (el && root) {
        programmatic.current = true;
        root.scrollTop = el.offsetTop - root.offsetTop - 8;
      }
    },
    [pageCount],
  );

  // Open on the page from the URL.
  useEffect(() => {
    if (initialPage > 1) goTo(initialPage);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on mount / version change
  }, [documentId, versionNo]);

  useEffect(() => onPageChange(current), [current, onPageChange]);

  const onScroll = () => {
    if (programmatic.current) {
      programmatic.current = false;
      return;
    }
    const root = scroller.current;
    if (!root) return;
    const mid = root.scrollTop + root.clientHeight / 3;
    let found = 1;
    for (const [n, el] of pageEls.current) {
      if (el.offsetTop - root.offsetTop <= mid) found = Math.max(found, n);
    }
    setCurrent(found);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      PageDown: () => goTo(current + 1),
      PageUp: () => goTo(current - 1),
      Home: () => goTo(1),
      End: () => goTo(pageCount),
      '+': () => setMode(nextZoom(zoom, 1)),
      '=': () => setMode(nextZoom(zoom, 1)),
      '-': () => setMode(nextZoom(zoom, -1)),
    };
    const action = keys[e.key];
    if (action && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      action();
    }
  };

  const pages = Array.from({ length: pageCount }, (_, i) => i + 1);
  const shouldLoad = (n: number) => near.has(n) || Math.abs(n - current) <= 1;

  return (
    <div className="flex flex-col min-h-0 h-full">
      <Toolbar
        aria-label={t('viewer.pageTools')}
        className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-subtle bg-surface"
      >
        <IconButton aria-label={t('viewer.toggleThumbnails')} aria-pressed={showRail} onPress={() => setShowRail((s) => !s)}>
          <Icon name="image" />
        </IconButton>
        <span className="h-5 border-l border-subtle mx-1" aria-hidden="true" />
        <IconButton aria-label={t('viewer.zoomOut')} isDisabled={zoom <= ZOOM_STEPS[0] + 0.001} onPress={() => setMode(nextZoom(zoom, -1))}>
          <Icon name="zoom-out" />
        </IconButton>
        <span className="min-w-12 text-center text-sm text-ink tabular-nums" data-testid="zoom-level">
          <span className="sr-only">{t('viewer.zoomLevel')}: </span>
          {percent}
        </span>
        <IconButton
          aria-label={t('viewer.zoomIn')}
          isDisabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]! - 0.001}
          onPress={() => setMode(nextZoom(zoom, 1))}
        >
          <Icon name="zoom-in" />
        </IconButton>
        <IconButton aria-label={t('viewer.fitWidth')} aria-pressed={mode === 'fit'} onPress={() => setMode('fit')}>
          <Icon name="fit-width" />
        </IconButton>
        <IconButton aria-label={t('viewer.rotate')} onPress={() => setRotation((r) => (r + 90) % 360)}>
          <Icon name="rotate" />
        </IconButton>
        <span className="h-5 border-l border-subtle mx-1" aria-hidden="true" />
        <IconButton aria-label={t('viewer.previousPage')} isDisabled={current <= 1} onPress={() => goTo(current - 1)}>
          <Icon name="chevron-left" />
        </IconButton>
        <span className="text-sm text-ink whitespace-nowrap" aria-live="polite" data-testid="page-indicator">
          {t('viewer.pageOf', { page: current, count: pageCount })}
        </span>
        <IconButton aria-label={t('viewer.nextPage')} isDisabled={current >= pageCount} onPress={() => goTo(current + 1)}>
          <Icon name="chevron-right" />
        </IconButton>
      </Toolbar>

      <div className="flex flex-1 min-h-0">
        {showRail && (
          <nav aria-label={t('viewer.thumbnails')} className="w-28 shrink-0 overflow-auto border-r border-subtle bg-surface p-2">
            <ol className="m-0 p-0 list-none flex flex-col gap-2">
              {pages.map((n) => (
                <li key={n}>
                  <button
                    type="button"
                    onClick={() => goTo(n)}
                    aria-current={n === current ? 'page' : undefined}
                    aria-label={t('viewer.goToPage', { page: n })}
                    className={cx(
                      'w-full flex flex-col items-center gap-1 p-1 rounded-control border-2 cursor-pointer bg-surface',
                      n === current ? 'border-ink' : 'border-transparent hover:border-control',
                    )}
                  >
                    <img
                      src={pageImageUrl(documentId, n, { size: 'thumb', version: versionNo })}
                      alt=""
                      loading="lazy"
                      className="w-full border border-subtle bg-surface"
                      style={{ transform: rotation ? `rotate(${rotation}deg)` : undefined }}
                    />
                    <span className="text-xs text-fg" aria-hidden="true">
                      {n}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>
        )}

        {/* The scrollable page area is focusable so PgUp/PgDn/Home/End and +/- work from the keyboard. */}
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <div
          ref={scroller}
          role="region"
          aria-label={t('viewer.pagesOf', { name: documentName })}
          // A scrollable region must be focusable to scroll it by keyboard (axe: scrollable-region-focusable).
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          onScroll={onScroll}
          onKeyDown={onKeyDown}
          className="flex-1 min-w-0 overflow-auto bg-canvas outline-none focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-[-2px]"
          data-testid="page-scroller"
        >
          <div className="flex flex-col items-center gap-4 py-4 px-6 w-max min-w-full">
            {pages.map((n) => {
              const box = pageBox(zoom, aspects[n] ?? DEFAULT_ASPECT, rotation);
              return (
                <div
                  key={n}
                  ref={(el) => {
                    if (el) pageEls.current.set(n, el);
                    else pageEls.current.delete(n);
                  }}
                  data-page={n}
                  className="relative bg-surface border border-subtle shadow-sm shrink-0"
                  style={{ width: box.boxW, height: box.boxH }}
                >
                  {shouldLoad(n) ? (
                    <img
                      src={pageImageUrl(documentId, n, { size: preset, version: versionNo })}
                      alt={t('viewer.pageAlt', { page: n, count: pageCount, name: documentName })}
                      decoding="async"
                      fetchPriority={n === 1 ? 'high' : 'auto'}
                      onLoad={(e) => {
                        const img = e.currentTarget;
                        if (img.naturalWidth && img.naturalHeight) {
                          const a = img.naturalHeight / img.naturalWidth;
                          setAspects((prev) => (Math.abs((prev[n] ?? 0) - a) < 0.001 ? prev : { ...prev, [n]: a }));
                        }
                      }}
                      className="absolute left-1/2 top-1/2 max-w-none"
                      style={{
                        width: box.imgW,
                        height: box.imgH,
                        transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                      }}
                    />
                  ) : (
                    <span className="sr-only">{t('viewer.pageAlt', { page: n, count: pageCount, name: documentName })}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
