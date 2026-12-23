import { normalizedPdfUrl, pageImageUrl, pageTextQueryKey, type PageText, type ViewMode } from '@dms/api-client';
import { Icon, IconButton, Segment, SegmentedControl, cx } from '@dms/ui';
import {
  DEFAULT_PAGE_SIZE,
  MAX_ZOOM,
  MIN_ZOOM,
  firstHitFrom,
  fitWidthZoom,
  nextZoom,
  normalizeRotation,
  stepHit,
  unionBox,
  type Rotation,
  type Size,
} from '@dms/viewer-core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Toolbar } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { AnnotationToolbar } from './annotations/AnnotationToolbar';
import { useAnnotationsApi } from './annotations/AnnotationsContext';
import { boxOf } from './annotations/model';
import type { PageHit } from './PageLayers';
import { PagesPane, type PageSource, type PagesPaneHandle } from './PageViewer';
import { usePdfDocument } from './pdf/usePdfDocument';
import { TextPane, type TextHit, type TextPaneHandle } from './TextPane';
import { RenditionSwitcher } from './redaction/RenditionSwitcher';
import { useContentView } from './redaction/RedactionContext';
import { pageIndexOf, useFindInDocument } from './text';
import { intlLocale } from '../../app/i18n';

/** Originals that `normalize` converts to PDF (T8.22): OOXML, ODF text, HTML and `.eml`. */
export const isConvertedType = (mime: string | null): boolean =>
  !!mime && (mime.startsWith('application/vnd.openxmlformats-officedocument.') || mime === 'application/vnd.oasis.opendocument.text' || mime === 'text/html' || mime === 'message/rfc822');

export interface DocumentViewerProps {
  documentId: string;
  documentName: string;
  versionNo: number;
  pageCount: number;
  /**
   * MIME type of the version's original. PDFs, images and, since Phase 8, Office, HTML and e-mail documents render with pdf.js from
   * `renditions/normalized_pdf` (the PDF that `normalize` made, Gotenberg for Office/HTML/eml); anything else, or a failed load, falls back to
   * the page images. The download button always serves the original with its own type.
   */
  mime: string | null;
  initialPage: number;
  onPageChange: (page: number) => void;
  view: ViewMode;
  onViewChange: (view: ViewMode) => void;
  /** Prefilled find query (e.g. from a search result, `?find=`). */
  initialFind?: string;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/**
 * Document viewer (T3.40, T3.41): toolbar (thumbnails, zoom, fit width, rotate, page navigation, view mode, find),
 * thumbnail rail, the virtualised page column (pdf.js for PDFs, page images otherwise or when pdf.js fails) and the
 * Text view. "Both" shows pages and text side by side; find hits are highlighted in both.
 */
export function DocumentViewer({
  documentId,
  documentName,
  versionNo,
  pageCount: versionPageCount,
  mime,
  initialPage,
  onPageChange,
  view,
  onViewChange,
  initialFind = '',
}: DocumentViewerProps) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const isPdf = mime === 'application/pdf' || !!mime?.startsWith('image/') || isConvertedType(mime);
  const { variant, contentKey } = useContentView();
  const pdf = usePdfDocument(normalizedPdfUrl(documentId, { version: versionNo, variant }), isPdf);
  const source: PageSource =
    pdf.status === 'ready' ? { kind: 'pdf', doc: pdf.doc } : isPdf && pdf.status === 'loading' ? { kind: 'loading' } : { kind: 'image' };
  const pageCount = pdf.status === 'ready' ? pdf.doc.numPages : versionPageCount;
  // Thumbnails past page 3 are rendered on first request (PIPE T3.22) and the browser has 6 connections per host:
  // the rail waits until the PDF is open (or the page images were chosen) so page 1 is not queued behind it.
  const railReady = source.kind !== 'loading';

  const pagesRef = useRef<PagesPaneHandle>(null);
  const textRef = useRef<TextPaneHandle>(null);
  const [zoomMode, setZoomMode] = useState<'fit' | number>('fit');
  const [rotation, setRotation] = useState<Rotation>(0);
  const [paneWidth, setPaneWidth] = useState(0);
  const [showRail, setShowRail] = useState(true);
  const [sizes, setSizes] = useState<Record<number, Size>>({});
  const [current, setCurrent] = useState(() => Math.min(Math.max(initialPage, 1), Math.max(versionPageCount, 1)));
  const [find, setFind] = useState(initialFind);
  const query = useDebounced(find, 250);
  const [activeHit, setActiveHit] = useState(-1);
  const findInput = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const ann = useAnnotationsApi();
  const reveal = ann?.reveal ?? null;

  const showPages = view !== 'text';
  const showText = view !== 'pages';

  const sizeOf = useCallback((page: number) => sizes[page] ?? sizes[1] ?? DEFAULT_PAGE_SIZE, [sizes]);
  const onPageSize = useCallback((page: number, size: Size) => {
    setSizes((prev) => {
      const old = prev[page];
      if (old && Math.abs(old.width - size.width) < 0.5 && Math.abs(old.height - size.height) < 0.5) return prev;
      return { ...prev, [page]: size };
    });
  }, []);

  const zoom = zoomMode === 'fit' ? fitWidthZoom(paneWidth || DEFAULT_PAGE_SIZE.width + 48, sizeOf(1), rotation) : zoomMode;
  // Fit-width zoom is continuous; round it so a few px of pane resize do not re-render every canvas.
  const renderZoom = Math.round(zoom * 100) / 100;
  const percent = new Intl.NumberFormat(intlLocale(i18n.language), { style: 'percent' }).format(renderZoom);

  useEffect(() => onPageChange(current), [current, onPageChange]);

  /* ---------------------------------------------------------------- find */
  const found = useFindInDocument(documentId, versionNo, pageCount, query);
  const hits = found.hits;
  // A new result set picks the first hit from the current page. Adjusted during render (only when the result set changes, not on
  // every page change), not in an effect: an effect left one or more renders showing "0 of N", for seconds on a loaded machine.
  const [hitsFor, setHitsFor] = useState<typeof hits | null>(null); // null: also on mount (a find from the URL)
  if (hitsFor !== hits) {
    setHitsFor(hits);
    setActiveHit(hits.length > 0 ? firstHitFrom(hits, current) : -1);
  }

  const { pageHits, textHits } = useMemo(() => {
    const pageHits = new Map<number, PageHit[]>();
    const textHits = new Map<number, TextHit[]>();
    hits.forEach((h, index) => {
      const text = qc.getQueryData<PageText>(pageTextQueryKey(documentId, versionNo, h.pageNo, contentKey));
      if (text) {
        const words = text.words.filter((w) => w.t.trim() !== '');
        const boxes = h.wordIndices.map((i) => words[i]).filter((w): w is NonNullable<typeof w> => !!w);
        if (boxes.length) pageHits.set(h.pageNo, [...(pageHits.get(h.pageNo) ?? []), { index, boxes }]);
        // Make sure the index exists (cached) for the Text view offsets.
        pageIndexOf(text);
      }
      textHits.set(h.pageNo, [...(textHits.get(h.pageNo) ?? []), { index, start: h.start, end: h.end }]);
    });
    return { pageHits, textHits };
  }, [hits, qc, documentId, versionNo, contentKey]);

  const revealHit = useCallback(
    (index: number) => {
      const h = hits[index];
      if (!h) return;
      setCurrent(h.pageNo);
      const boxes = pageHits.get(h.pageNo)?.find((p) => p.index === index)?.boxes ?? [];
      pagesRef.current?.scrollToPage(h.pageNo, unionBox(boxes) ?? undefined);
      // The text section may need a render with its <mark>s before it can be scrolled to.
      textRef.current?.scrollToPage(h.pageNo);
      requestAnimationFrame(() => textRef.current?.scrollToHit(index));
    },
    [hits, pageHits],
  );

  useEffect(() => {
    if (activeHit >= 0) revealHit(activeHit);
  }, [activeHit, revealHit]);

  const step = (dir: 1 | -1) => {
    if (hits.length === 0) return;
    setActiveHit((a) => stepHit(a < 0 ? (dir > 0 ? -1 : 0) : a, dir, hits.length));
  };

  const findStatus = !query.trim()
    ? ''
    : found.searching
      ? t('viewer.find.searching', { loaded: found.loaded, count: pageCount })
      : hits.length === 0
        ? t('viewer.find.noMatches')
        : t('viewer.find.position', { current: activeHit + 1, count: hits.length });

  /* ---------------------------------------------------------------- navigation */
  const goTo = useCallback(
    (n: number) => {
      const page = Math.min(Math.max(n, 1), pageCount);
      setCurrent(page);
      pagesRef.current?.scrollToPage(page);
      textRef.current?.scrollToPage(page);
    },
    [pageCount],
  );

  // Open on the page from the URL once the pane exists.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || pageCount === 0) return;
    opened.current = true;
    if (initialPage > 1) requestAnimationFrame(() => goTo(initialPage));
  }, [goTo, initialPage, pageCount]);

  // The Annotations tab asked to show a mark: scroll the pages (and the text) to it.
  useEffect(() => {
    if (!reveal) return;
    const a = reveal.annotation;
    setCurrent(a.page);
    pagesRef.current?.scrollToPage(a.page, boxOf(a));
    textRef.current?.scrollToPage(a.page);
  }, [reveal]);

  const textRoot = useCallback(() => rootRef.current?.querySelector<HTMLElement>('[data-testid="text-pane"]') ?? null, []);

  const onPaneCurrent = useCallback((page: number) => setCurrent(page), []);

  const onKeyDown = (e: KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      PageDown: () => goTo(current + 1),
      PageUp: () => goTo(current - 1),
      Home: () => goTo(1),
      End: () => goTo(pageCount),
      '+': () => setZoomMode(nextZoom(zoom, 1)),
      '=': () => setZoomMode(nextZoom(zoom, 1)),
      '-': () => setZoomMode(nextZoom(zoom, -1)),
    };
    const action = keys[e.key];
    if (action && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      action();
    }
  };

  /** Ctrl/Cmd+F inside the viewer focuses "Find in document" (like pdf.js). */
  const onViewerKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      findInput.current?.focus();
      findInput.current?.select();
    }
  };

  const pages = useMemo(() => Array.from({ length: pageCount }, (_, i) => i + 1), [pageCount]);

  return (
    // The handler only intercepts Ctrl+F bubbling from controls inside the viewer.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div ref={rootRef} className="flex flex-col min-h-0 h-full" onKeyDown={onViewerKeyDown}>
      <Toolbar aria-label={t('viewer.pageTools')} className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-subtle bg-surface">
        <IconButton aria-label={t('viewer.toggleThumbnails')} aria-pressed={showRail} onPress={() => setShowRail((s) => !s)}>
          <Icon name="image" />
        </IconButton>
        <span className="h-5 border-s border-subtle mx-1" aria-hidden="true" />
        <IconButton aria-label={t('viewer.zoomOut')} isDisabled={!showPages || zoom <= MIN_ZOOM + 0.001} onPress={() => setZoomMode(nextZoom(zoom, -1))}>
          <Icon name="zoom-out" />
        </IconButton>
        <span className="min-w-12 text-center text-sm text-ink tabular-nums" data-testid="zoom-level">
          <span className="sr-only">{t('viewer.zoomLevel')}: </span>
          {percent}
        </span>
        <IconButton aria-label={t('viewer.zoomIn')} isDisabled={!showPages || zoom >= MAX_ZOOM - 0.001} onPress={() => setZoomMode(nextZoom(zoom, 1))}>
          <Icon name="zoom-in" />
        </IconButton>
        <IconButton aria-label={t('viewer.fitWidth')} aria-pressed={zoomMode === 'fit'} isDisabled={!showPages} onPress={() => setZoomMode('fit')}>
          <Icon name="fit-width" />
        </IconButton>
        <IconButton aria-label={t('viewer.rotate')} isDisabled={!showPages} onPress={() => setRotation((r) => normalizeRotation(r + 90))}>
          <Icon name="rotate" />
        </IconButton>
        <span className="h-5 border-s border-subtle mx-1" aria-hidden="true" />
        <IconButton aria-label={t('viewer.previousPage')} isDisabled={current <= 1} onPress={() => goTo(current - 1)}>
          <Icon name="chevron-left" />
        </IconButton>
        <span className="text-sm text-ink whitespace-nowrap" aria-live="polite" data-testid="page-indicator">
          {t('viewer.pageOf', { page: current, count: pageCount })}
        </span>
        <IconButton aria-label={t('viewer.nextPage')} isDisabled={current >= pageCount} onPress={() => goTo(current + 1)}>
          <Icon name="chevron-right" />
        </IconButton>
        <span className="h-5 border-s border-subtle mx-1" aria-hidden="true" />
        <span className="text-sm text-fg" aria-hidden="true">
          {t('viewer.view.label')}
        </span>
        <SegmentedControl aria-label={t('viewer.view.label')} value={view} onChange={onViewChange}>
          <Segment id="pages">{t('viewer.view.page')}</Segment>
          <Segment id="text">{t('viewer.view.text')}</Segment>
          <Segment id="both">{t('viewer.view.both')}</Segment>
        </SegmentedControl>
        <RenditionSwitcher />
        <div role="search" aria-label={t('viewer.find.label')} className="ms-auto flex items-center gap-1">
          <span className="relative inline-flex items-center">
            <Icon name="search" size={14} className="absolute start-2 text-muted pointer-events-none" />
            <input
              ref={findInput}
              type="search"
              value={find}
              onChange={(e) => setFind(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  step(e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape' && find) {
                  e.preventDefault();
                  setFind('');
                }
              }}
              aria-label={t('viewer.find.label')}
              aria-describedby="find-status"
              placeholder={t('viewer.find.placeholder')}
              className="h-control w-48 ps-7 pe-2 rounded-control border border-control bg-surface text-ink text-sm placeholder:text-muted"
            />
          </span>
          <span id="find-status" role="status" className={cx('text-sm text-fg whitespace-nowrap tabular-nums', !findStatus && 'sr-only')} data-testid="find-status">
            {findStatus}
          </span>
          <IconButton aria-label={t('viewer.find.previous')} isDisabled={hits.length === 0} onPress={() => step(-1)}>
            <Icon name="chevron-up" />
          </IconButton>
          <IconButton aria-label={t('viewer.find.next')} isDisabled={hits.length === 0} onPress={() => step(1)}>
            <Icon name="chevron-down" />
          </IconButton>
        </div>
      </Toolbar>
      <AnnotationToolbar page={current} showText={showText} textRoot={textRoot} />

      <div className="flex flex-1 min-h-0">
        {showRail && (
          <nav aria-label={t('viewer.thumbnails')} className="w-28 shrink-0 overflow-auto border-e border-subtle bg-surface p-2">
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
                    {railReady ? (
                      <img
                        src={pageImageUrl(documentId, n, { size: 'thumb', version: versionNo, variant })}
                        alt=""
                        loading="lazy"
                        width={88}
                        height={114}
                        className="w-full h-auto border border-subtle bg-surface"
                        style={{ transform: rotation ? `rotate(${rotation}deg)` : undefined }}
                      />
                    ) : (
                      <span className="block w-full aspect-[88/114] border border-subtle bg-surface" />
                    )}
                    <span className="text-xs text-fg" aria-hidden="true">
                      {n}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>
        )}
        {showPages && (
          <PagesPane
            ref={pagesRef}
            documentId={documentId}
            documentName={documentName}
            versionNo={versionNo}
            pageCount={pageCount}
            source={source}
            zoom={renderZoom}
            rotation={rotation}
            sizeOf={sizeOf}
            onPageSize={onPageSize}
            onCurrentPage={onPaneCurrent}
            onWidth={setPaneWidth}
            onKeyDown={onKeyDown}
            withText
            hitsByPage={pageHits}
            activeHit={activeHit}
          />
        )}
        {showText && (
          <div className={cx('flex min-h-0 min-w-0', showPages ? 'w-[min(42%,36rem)] shrink-0 border-s border-subtle' : 'flex-1')}>
            <TextPane
              ref={textRef}
              documentId={documentId}
              documentName={documentName}
              versionNo={versionNo}
              pageCount={pageCount}
              hitsByPage={textHits}
              activeHit={activeHit}
              onCurrentPage={onPaneCurrent}
              onKeyDown={onKeyDown}
              tracksCurrent={!showPages}
            />
          </div>
        )}
      </div>
    </div>
  );
}
