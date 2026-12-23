import { pageImageUrl, type ValueBox } from '@dms/api-client';
import { cx } from '@dms/ui';
import { useEffect, useRef, useState, type PointerEvent } from 'react';

export type BoxTone = 'ok' | 'low' | 'edited';

export interface FieldBox {
  key: string;
  label: string;
  /** Text shown in the tag and read by assistive technology ("Vendor: Acme SA"). */
  text: string;
  box: ValueBox;
  tone: BoxTone;
}

export interface CaptureRect {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

export interface ReviewPageViewProps {
  documentId: string;
  /** The version the values were read on, so the boxes match the page image (null: the current version). */
  versionNo: number | null;
  page: number;
  zoom: number;
  boxes: readonly FieldBox[];
  activeKey: string | null;
  /** Bumps whenever the page should scroll to `scrollTo`. */
  scrollSignal: number;
  scrollTo: ValueBox | null;
  disabled: boolean;
  onBoxFocus: (key: string) => void;
  onBoxHover: (key: string | null) => void;
  onCapture: (rect: CaptureRect) => void;
  label: string;
}

export const BASE_WIDTH = 640;
const DRAG_PX = 5;

const toneClass: Record<BoxTone, string> = {
  ok: 'border-success text-success',
  low: 'border-danger text-danger',
  edited: 'border-ink text-ink',
};

/**
 * The page image with the field boxes over it and the capture surface (T9.41). Boxes are fractions of the page as displayed, so they are
 * drawn in percent and follow any zoom. A click captures the word under the pointer, a drag captures the words inside the rectangle. The
 * geometry is left to right whatever the interface direction (page coordinates are top-left, unrotated).
 */
export function ReviewPageView({ documentId, versionNo, page, zoom, boxes, activeKey, scrollSignal, scrollTo, disabled, onBoxFocus, onBoxHover, onCapture, label }: ReviewPageViewProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const start = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  // Scroll so the box sits a third down the viewport, once the image has its size.
  useEffect(() => {
    const s = scroller.current;
    const el = surface.current;
    if (!s || !el || !scrollTo || !loaded) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    s.scrollTo({ top: Math.max(0, scrollTo.y * h - s.clientHeight / 3), left: Math.max(0, (scrollTo.x + scrollTo.w / 2) * w - s.clientWidth / 2) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollSignal, loaded, zoom]);

  const frac = (e: PointerEvent) => {
    const r = surface.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const down = (e: PointerEvent) => {
    if (disabled || e.button !== 0) return;
    const p = frac(e);
    start.current = { px: e.clientX, py: e.clientY, ...p };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    const s = start.current;
    if (!s || Math.hypot(e.clientX - s.px, e.clientY - s.py) < DRAG_PX) return;
    const p = frac(e);
    setDrag({ x0: s.x, y0: s.y, x1: p.x, y1: p.y });
  };
  const up = (e: PointerEvent) => {
    const s = start.current;
    start.current = null;
    if (!s) return;
    const p = frac(e);
    if (Math.hypot(e.clientX - s.px, e.clientY - s.py) < DRAG_PX) onCapture({ x: s.x, y: s.y });
    else onCapture({ x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) });
    setDrag(null);
  };

  return (
    <div ref={scroller} dir="ltr" className="overflow-auto max-h-[75vh] bg-subtle border border-subtle rounded-card p-3" data-testid="review-page-scroller" tabIndex={-1}>
      <div ref={surface} className="relative bg-surface shadow-sm" style={{ width: BASE_WIDTH * zoom }} data-testid="review-page" data-loaded={loaded ? 'true' : undefined}>
        <img
          src={pageImageUrl(documentId, page, { size: zoom > 1.5 ? 'zoom' : 'view', version: versionNo ?? undefined })}
          alt={label}
          className="block w-full h-auto select-none"
          draggable={false}
          onLoad={() => setLoaded(true)}
        />
        <div
          data-testid="review-capture-surface"
          className={cx('absolute inset-0 touch-none', disabled ? 'cursor-not-allowed' : 'cursor-crosshair')}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={() => {
            start.current = null;
            setDrag(null);
          }}
        >
          {drag && (
            <div
              className="absolute border-2 border-dashed border-primary bg-primary/10"
              style={{ left: `${Math.min(drag.x0, drag.x1) * 100}%`, top: `${Math.min(drag.y0, drag.y1) * 100}%`, width: `${Math.abs(drag.x1 - drag.x0) * 100}%`, height: `${Math.abs(drag.y1 - drag.y0) * 100}%` }}
            />
          )}
        </div>
        {boxes.map((b) => {
          const active = b.key === activeKey;
          return (
            <div
              key={b.key}
              data-testid={`field-box-${b.key}`}
              data-active={active ? 'true' : undefined}
              className={cx('absolute border-2 rounded-[2px] pointer-events-none', toneClass[b.tone], active ? 'bg-highlight/40 outline-2 outline-offset-1 outline-ink' : 'bg-transparent')}
              style={{ left: `${b.box.x * 100}%`, top: `${b.box.y * 100}%`, width: `${b.box.w * 100}%`, height: `${b.box.h * 100}%` }}
            >
              <button
                type="button"
                // eslint-disable-next-line dms/logical-css -- label sits on a page-geometry box (physical left)
                className="pointer-events-auto absolute left-0 bottom-full mb-0.5 px-1 py-0 text-[11px] leading-4 bg-surface border border-current rounded-sm whitespace-nowrap cursor-pointer"
                aria-label={b.text}
                onClick={(e) => {
                  e.stopPropagation();
                  onBoxFocus(b.key);
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseEnter={() => onBoxHover(b.key)}
                onMouseLeave={() => onBoxHover(null)}
                onFocus={() => onBoxHover(b.key)}
                onBlur={() => onBoxHover(null)}
              >
                <bdi>{b.label}</bdi>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
