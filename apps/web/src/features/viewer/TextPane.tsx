import { Skeleton, cx } from '@dms/ui';
import { linesOf, splitRuns } from '@dms/viewer-core';
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { pageIndexOf, usePageText } from './text';

export interface TextPaneHandle {
  scrollToPage: (page: number) => void;
  /** Scrolls the hit's `<mark>` into view (centre). */
  scrollToHit: (hitIndex: number) => void;
}

/** Hits of one page as offsets in the page's canonical text (viewer-core `PageIndex.text`). */
export interface TextHit {
  index: number;
  start: number;
  end: number;
}

export interface TextPaneProps {
  ref?: Ref<TextPaneHandle>;
  documentId: string;
  documentName: string;
  versionNo: number;
  pageCount: number;
  hitsByPage: ReadonlyMap<number, TextHit[]>;
  activeHit: number;
  onCurrentPage: (page: number) => void;
  onKeyDown: (e: KeyboardEvent) => void;
  /** True when this pane drives the current page (Text view). */
  tracksCurrent: boolean;
}

/** Words under this OCR confidence are underlined in the Text view (the page's mean is shown in the heading). */
export const LOW_CONFIDENCE = 0.6;

/** Splits a run of a line into plain and low-confidence pieces; `from` is the run's offset in the line. */
function splitLow(text: string, from: number, low: ReadonlyArray<[number, number]>): Array<{ text: string; low: boolean }> {
  const out: Array<{ text: string; low: boolean }> = [];
  let pos = 0;
  for (const [s, e] of low) {
    const a = Math.max(s - from, pos);
    const b = Math.min(e - from, text.length);
    if (b <= a) continue;
    if (a > pos) out.push({ text: text.slice(pos, a), low: false });
    out.push({ text: text.slice(a, b), low: true });
    pos = b;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), low: false });
  return out;
}

const TextPage = memo(function TextPage({
  documentId,
  versionNo,
  page,
  enabled,
  hits,
  activeHit,
}: {
  documentId: string;
  versionNo: number;
  page: number;
  enabled: boolean;
  hits: TextHit[] | undefined;
  activeHit: number;
}) {
  const { t } = useTranslation();
  const query = usePageText(documentId, versionNo, page, enabled);
  const headingId = `text-page-${page}`;
  const body = (() => {
    if (query.isError) return <p className="m-0 text-danger text-sm">{t('viewer.text.loadFailed')}</p>;
    if (!query.data) {
      // Pulse only while fetching: sections far from the viewport wait without an endless animation.
      return query.isFetching ? <Skeleton lines={6} /> : <div aria-hidden="true" className="h-24" />;
    }
    const index = pageIndexOf(query.data);
    const lines = linesOf(index, query.data.words);
    if (lines.length === 0) return <p className="m-0 text-muted text-sm">{t('viewer.text.empty')}</p>;
    const pageHits = hits ?? [];
    const ocr = query.data.source === 'ocr';
    const real = query.data.words.filter((x) => x.t.trim() !== '');
    const percent = query.data.confidence === null ? null : Math.round(query.data.confidence * 100);
    return (
      // OCR text is in logical order: the browser's bidi algorithm lays an Arabic page out right to left (never reverse the text).
      <div className="flex flex-col gap-0.5" dir={ocr && query.data.dir ? query.data.dir : undefined} data-source={query.data.source}>
        {ocr && (
          <p className="m-0 mb-1 text-muted text-xs" data-testid="ocr-info">
            {t('viewer.text.ocrInfo', { language: query.data.language ?? '', confidence: percent ?? 0 })}
          </p>
        )}
        {lines.map((line, i) => {
          const inLine = pageHits
            .filter((h) => h.start < line.end && h.end > line.start)
            .map((h) => ({ index: h.index, start: Math.max(h.start, line.start) - line.start, end: Math.min(h.end, line.end) - line.start }));
          const runs = splitRuns(index.text.slice(line.start, line.end), inLine);
          const low: Array<[number, number]> = ocr
            ? line.words.flatMap((w) => ((real[w]?.c ?? 1) < LOW_CONFIDENCE ? [[index.spans[w]![0] - line.start, index.spans[w]![1] - line.start] as [number, number]] : []))
            : [];
          let at = 0;
          return (
            <p key={i} data-line-start={line.start} dir="auto" className="m-0 text-ink leading-6 whitespace-pre-wrap break-words">
              {runs.map((r, j) => {
                const from = at;
                at += r.text.length;
                return r.hit === null ? (
                  low.length ? (
                    splitLow(r.text, from, low).map((piece, k) =>
                      piece.low ? (
                        <span key={`${j}-${k}`} data-low-confidence="true" title={t('viewer.text.lowWord')} className="underline decoration-dotted decoration-warning underline-offset-4">
                          {piece.text}
                        </span>
                      ) : (
                        <span key={`${j}-${k}`}>{piece.text}</span>
                      ),
                    )
                  ) : (
                    <span key={j}>{r.text}</span>
                  )
                ) : (
                  <mark
                    key={j}
                    data-hit={r.hit}
                    data-active={r.hit === activeHit ? 'true' : undefined}
                    className={cx('bg-highlight text-ink rounded-[2px] px-px', r.hit === activeHit && 'outline-2 outline-ink outline-offset-1')}
                  >
                    {r.text}
                  </mark>
                );
              })}
            </p>
          );
        })}
        {query.data.source === 'ocr' && query.data.confidence !== null && query.data.confidence < 0.6 && (
          <p className="m-0 mt-2 text-warning text-xs">{t('viewer.text.lowConfidence')}</p>
        )}
      </div>
    );
  })();
  return (
    <section aria-labelledby={headingId} data-text-page={page} className="flex flex-col gap-2 py-4 border-b border-subtle min-h-32">
      <h2 id={headingId} className="m-0 label-mono text-muted">
        {t('viewer.text.pageHeading', { page })}
      </h2>
      {body}
    </section>
  );
});

/**
 * The Text view (T3.41): each page's text as real, selectable HTML (the accessible alternative to the page image,
 * SC 1.1.1), loaded as sections come near the viewport. Find hits are `<mark>`s; the current one is outlined.
 */
export function TextPane({ ref, documentId, documentName, versionNo, pageCount, hitsByPage, activeHit, onCurrentPage, onKeyDown, tracksCurrent }: TextPaneProps) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState<Set<number>>(() => new Set([1, 2, 3]));

  useEffect(() => {
    const root = scroller.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) =>
        setNear((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const e of entries) {
            const n = Number((e.target as HTMLElement).dataset.textPage);
            if (e.isIntersecting && !next.has(n)) {
              next.add(n);
              changed = true;
            }
          }
          return changed ? next : prev;
        }),
      { root, rootMargin: '200% 0px' },
    );
    for (const el of root.querySelectorAll<HTMLElement>('[data-text-page]')) io.observe(el);
    return () => io.disconnect();
  }, [pageCount, documentId, versionNo]);

  const sectionOf = (page: number) => scroller.current?.querySelector<HTMLElement>(`[data-text-page="${page}"]`) ?? null;

  useImperativeHandle(ref, () => ({
    scrollToPage(page) {
      const root = scroller.current;
      const el = sectionOf(page);
      if (root && el) root.scrollTop = el.offsetTop; // the scroller is positioned: offsets are relative to it
      setNear((prev) => (prev.has(page) ? prev : new Set([...prev, page])));
    },
    scrollToHit(hitIndex) {
      const mark = scroller.current?.querySelector<HTMLElement>(`mark[data-hit="${hitIndex}"]`);
      if (typeof mark?.scrollIntoView === 'function') mark.scrollIntoView({ block: 'center', inline: 'nearest' });
    },
  }));

  const onScroll = useCallback(() => {
    if (!tracksCurrent) return;
    const root = scroller.current;
    if (!root) return;
    const line = root.scrollTop + root.clientHeight / 3;
    let found = 1;
    for (const el of root.querySelectorAll<HTMLElement>('[data-text-page]')) {
      if (el.offsetTop <= line) found = Number(el.dataset.textPage);
      else break;
    }
    onCurrentPage(found);
  }, [tracksCurrent, onCurrentPage]);

  const pages = useMemo(() => Array.from({ length: pageCount }, (_, i) => i + 1), [pageCount]);

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={scroller}
      role="region"
      aria-label={t('viewer.text.region', { name: documentName })}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      className="relative flex-1 min-w-0 overflow-auto bg-surface px-6 outline-none focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-[-2px]"
      data-testid="text-pane"
    >
      <div className="max-w-[72ch] mx-auto">
        {pages.map((n) => (
          <TextPage
            key={n}
            documentId={documentId}
            versionNo={versionNo}
            page={n}
            enabled={near.has(n) || hitsByPage.has(n)}
            hits={hitsByPage.get(n)}
            activeHit={activeHit}
          />
        ))}
      </div>
    </div>
  );
}
