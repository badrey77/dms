/**
 * Annotation geometry (D-19): boxes are `{x, y, w, h}` normalised to 0–1 in the unrotated page space, so a mark drawn
 * at any zoom or rotation lands on the same place of the page (`pixelToNorm` / `normToPixel` do the view mapping).
 * These helpers build and adjust the boxes: drag boxes, snapping a drag to the page's words, one rectangle per text
 * line for highlights, defaults for click-to-place marks, and keyboard nudging.
 */
import type { Box, Point } from './geometry';
import { unionBox } from './geometry';

/** The smallest box the API accepts as a drawn mark (drags smaller than this are treated as a click). */
export const MIN_DRAG = 0.004;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** The box spanned by two points (any corner order), clamped to the page. */
export function dragBox(a: Point, b: Point): Box {
  const x0 = clamp01(Math.min(a.x, b.x));
  const y0 = clamp01(Math.min(a.y, b.y));
  const x1 = clamp01(Math.max(a.x, b.x));
  const y1 = clamp01(Math.max(a.y, b.y));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** True when a drag is big enough to be a drawn box rather than a click. */
export function isDrawn(b: Box): boolean {
  return b.w >= MIN_DRAG && b.h >= MIN_DRAG;
}

/** A box of `w` × `h` centred on `p`, moved to stay inside the page. */
export function boxAround(p: Point, w: number, h: number): Box {
  return { x: Math.min(1 - w, Math.max(0, p.x - w / 2)), y: Math.min(1 - h, Math.max(0, p.y - h / 2)), w, h };
}

/** Moves a box by `(dx, dy)` and keeps it inside the page. */
export function nudgeBox(b: Box, dx: number, dy: number): Box {
  return { ...b, x: Math.min(1 - b.w, Math.max(0, b.x + dx)), y: Math.min(1 - b.h, Math.max(0, b.y + dy)) };
}

/** Grows or shrinks a box (anchored at its top-left corner), within the page and above a minimum size. */
export function resizeBox(b: Box, dw: number, dh: number): Box {
  return { ...b, w: Math.min(1 - b.x, Math.max(MIN_DRAG * 2, b.w + dw)), h: Math.min(1 - b.y, Math.max(MIN_DRAG * 2, b.h + dh)) };
}

const area = (b: Box) => Math.max(0, b.w) * Math.max(0, b.h);

/** Overlap area of two boxes. */
export function intersectionArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * Indices of the words a dragged box covers: a word counts when at least `coverage` (default 40 %) of its own area
 * lies inside the box, so a drag across a line picks its words but not the neighbouring lines.
 */
export function wordsInBox(words: readonly Box[], box: Box, coverage = 0.4): number[] {
  const out: number[] = [];
  words.forEach((w, i) => {
    const a = area(w);
    if (a > 0 && intersectionArea(w, box) / a >= coverage) out.push(i);
  });
  return out;
}

/**
 * One rectangle per text line for a set of words (in reading order): consecutive words whose vertical centres fall
 * inside the previous word's band share a line. Gives the `rects` of a highlight.
 */
export function lineRects(words: readonly Box[]): Box[] {
  const lines: Box[][] = [];
  let prev: Box | null = null;
  for (const w of words) {
    const centre = w.y + w.h / 2;
    const sameLine = prev !== null && centre >= prev.y && centre <= prev.y + prev.h && w.x >= prev.x - 1e-6;
    if (sameLine) lines[lines.length - 1]!.push(w);
    else lines.push([w]);
    prev = w;
  }
  return lines.map((l) => unionBox(l)!).map(round);
}

/** Rounds a box to 5 decimals (the API stores doubles; this keeps payloads short and `x + w <= 1` exact enough). */
export function round(b: Box): Box {
  const r = (v: number) => Math.round(v * 1e5) / 1e5;
  const x = r(b.x);
  const y = r(b.y);
  return { x, y, w: Math.min(r(b.w), r(1 - x)), h: Math.min(r(b.h), r(1 - y)) };
}
