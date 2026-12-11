import type { PageWord } from '@dms/api-client';
import { cx } from '@dms/ui';
import type { Box } from '@dms/viewer-core';
import { memo } from 'react';

/** Glyph widths at 100 px for the overlay font, measured once per word text (canvas `measureText`). */
const widthAt100 = new Map<string, number>();
let measureCtx: CanvasRenderingContext2D | null | undefined;
const OVERLAY_FONT = 'sans-serif';

function measure(text: string): number {
  let w = widthAt100.get(text);
  if (w !== undefined) return w;
  if (measureCtx === undefined) {
    // jsdom has no canvas; fall back to an average glyph width there.
    const jsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
    measureCtx = jsdom || typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    if (measureCtx) measureCtx.font = `100px ${OVERLAY_FONT}`;
  }
  w = measureCtx ? measureCtx.measureText(text).width : text.length * 55;
  widthAt100.set(text, w);
  return w;
}

export interface WordLayerProps {
  words: readonly PageWord[];
  /**
   * The page box in CSS px before the view-only rotation (the layer is rotated with the page by CSS). Word boxes are
   * fractions of the page as displayed with its own `/Rotate` applied, the same frame as the pdf.js viewport.
   */
  width: number;
  height: number;
}

/**
 * Invisible, selectable words over the page image or canvas (UI plan §3.2 "Both"): each word is a transparent
 * span stretched to its box, so selection and copy follow the page. Hidden from assistive technology: the Text
 * view is the accessible version of the same text.
 */
export const WordLayer = memo(function WordLayer({ words, width, height }: WordLayerProps) {
  return (
    <div className="word-layer absolute inset-0 overflow-hidden leading-none" aria-hidden="true" data-testid="word-layer">
      {words.map((w, i) => {
        const boxW = w.w * width;
        const boxH = w.h * height;
        const fontSize = Math.max(1, boxH * 0.92);
        const natural = (measure(w.t) * fontSize) / 100;
        const scaleX = natural > 0 ? boxW / natural : 1;
        return (
          <span key={i}>
            <span
              className="absolute whitespace-pre text-transparent cursor-text origin-top-left"
              style={{
                left: w.x * width,
                top: w.y * height,
                height: boxH,
                fontSize,
                lineHeight: `${boxH}px`,
                fontFamily: OVERLAY_FONT,
                transform: `scaleX(${scaleX})`,
              }}
            >
              {w.t}
            </span>{' '}
          </span>
        );
      })}
    </div>
  );
});

export interface PageHit {
  /** Document-wide hit index. */
  index: number;
  boxes: Box[];
}

export interface HitLayerProps {
  hits: readonly PageHit[];
  activeHit: number;
  width: number;
  height: number;
}

/** Find-in-document highlights on the page (sticky yellow, the current hit outlined in ink). */
export const HitLayer = memo(function HitLayer({ hits, activeHit, width, height }: HitLayerProps) {
  if (hits.length === 0) return null;
  return (
    <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
      {hits.flatMap((h) =>
        h.boxes.map((b, j) => (
          <div
            key={`${h.index}:${j}`}
            data-hit={h.index}
            data-testid="page-hit"
            data-active={h.index === activeHit ? 'true' : undefined}
            className={cx('absolute bg-highlight mix-blend-multiply rounded-[2px]', h.index === activeHit && 'outline-2 outline-ink outline-offset-1')}
            style={{ left: b.x * width - 1, top: b.y * height - 1, width: b.w * width + 2, height: b.h * height + 2 }}
          />
        )),
      )}
    </div>
  );
});
