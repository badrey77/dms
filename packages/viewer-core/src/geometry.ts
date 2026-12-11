/**
 * Page geometry shared by every viewer (web, later mobile and portal). UI plan §3: every box the backend sends
 * (OCR / text-layer words, search hits, annotations, redactions) is `{x, y, w, h}` normalised 0–1 of the page **as
 * displayed** at view rotation 0, origin top-left: the PDF's crop box and `/Rotate` are already applied (PIPE
 * T3.20), which is also the frame of the page images and of a pdf.js viewport at its default rotation. "Unrotated"
 * below means "before the view-only rotation" (the rotate button); the viewer applies zoom and that rotation.
 *
 * Units:
 * - "CSS size" of a page = its size in CSS px at zoom 1 (PDF points × 96/72; page images use their aspect ratio
 *   and the default page width).
 * - "Pixel" = CSS px on screen after zoom (and rotation, for the functions that take one).
 */

/** Rotation of the view, clockwise, in degrees. */
export type Rotation = 0 | 90 | 180 | 270;

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

/** A rectangle; normalised (0–1) or in pixels depending on the function. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** CSS px per PDF point (PDF user space is 72 dpi, CSS is 96 dpi). */
export const CSS_PX_PER_PT = 96 / 72;

/** CSS width of a page at 100% when the real size is not known yet (US Letter / A4 at 96 dpi ≈ 816 px). */
export const DEFAULT_PAGE_WIDTH = 816;
/** Height / width of a US Letter page, the placeholder aspect before a page reports its real size. */
export const DEFAULT_ASPECT = 11 / 8.5;
export const DEFAULT_PAGE_SIZE: Size = { width: DEFAULT_PAGE_WIDTH, height: Math.round(DEFAULT_PAGE_WIDTH * DEFAULT_ASPECT) };

export const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
export const MIN_ZOOM = ZOOM_STEPS[0];
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;

/** Any angle → 0, 90, 180 or 270 (multiples of 90°, negative angles wrap). */
export function normalizeRotation(deg: number): Rotation {
  const r = (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
  return r as Rotation;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** The next zoom step up (`1`) or down (`-1`) from `current`. */
export function nextZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > current + 0.001) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) ?? MIN_ZOOM;
}

/** Page size in CSS px at zoom 1 from a PDF page size in points. */
export function sizeFromPoints(widthPt: number, heightPt: number): Size {
  return { width: widthPt * CSS_PX_PER_PT, height: heightPt * CSS_PX_PER_PT };
}

const sideways = (rotation: Rotation) => rotation === 90 || rotation === 270;

/** On-screen box of a page: its zoomed size, width and height swapped when the view is turned sideways. */
export function displaySize(size: Size, zoom: number, rotation: Rotation = 0): Size {
  const w = size.width * zoom;
  const h = size.height * zoom;
  return sideways(rotation) ? { width: h, height: w } : { width: w, height: h };
}

/** Zoom at which a page (with its rotation) fills `containerWidth` minus `padding` px. */
export function fitWidthZoom(containerWidth: number, size: Size, rotation: Rotation = 0, padding = 48): number {
  const pageWidth = sideways(rotation) ? size.height : size.width;
  if (pageWidth <= 0 || containerWidth <= 0) return 1;
  return clampZoom((containerWidth - padding) / pageWidth);
}

/** Zoom at which a whole page fits `container`. */
export function fitPageZoom(container: Size, size: Size, rotation: Rotation = 0, padding = 48): number {
  const d = displaySize(size, 1, rotation);
  if (d.width <= 0 || d.height <= 0) return 1;
  return clampZoom(Math.min((container.width - padding) / d.width, (container.height - padding) / d.height));
}

/**
 * Normalised point (unrotated page space) → normalised point in the rotated view (clockwise rotation).
 * Both are 0–1 relative to their own (possibly swapped) box.
 */
export function rotatePoint(p: Point, rotation: Rotation): Point {
  switch (rotation) {
    case 90:
      return { x: 1 - p.y, y: p.x };
    case 180:
      return { x: 1 - p.x, y: 1 - p.y };
    case 270:
      return { x: p.y, y: 1 - p.x };
    default:
      return { x: p.x, y: p.y };
  }
}

/** Inverse of `rotatePoint`. */
export function unrotatePoint(p: Point, rotation: Rotation): Point {
  switch (rotation) {
    case 90:
      return { x: p.y, y: 1 - p.x };
    case 180:
      return { x: 1 - p.x, y: 1 - p.y };
    case 270:
      return { x: 1 - p.y, y: p.x };
    default:
      return { x: p.x, y: p.y };
  }
}

/** Normalised box → normalised box in the rotated view (still axis-aligned). */
export function rotateBox(b: Box, rotation: Rotation): Box {
  const a = rotatePoint({ x: b.x, y: b.y }, rotation);
  const c = rotatePoint({ x: b.x + b.w, y: b.y + b.h }, rotation);
  const x = Math.min(a.x, c.x);
  const y = Math.min(a.y, c.y);
  return { x, y, w: Math.abs(c.x - a.x), h: Math.abs(c.y - a.y) };
}

/** Inverse of `rotateBox`. */
export function unrotateBox(b: Box, rotation: Rotation): Box {
  const a = unrotatePoint({ x: b.x, y: b.y }, rotation);
  const c = unrotatePoint({ x: b.x + b.w, y: b.y + b.h }, rotation);
  const x = Math.min(a.x, c.x);
  const y = Math.min(a.y, c.y);
  return { x, y, w: Math.abs(c.x - a.x), h: Math.abs(c.y - a.y) };
}

/** Normalised box (unrotated page space) → pixel box inside the displayed page (zoom and rotation applied). */
export function normToPixel(b: Box, size: Size, zoom: number, rotation: Rotation = 0): Box {
  const d = displaySize(size, zoom, rotation);
  const r = rotateBox(b, rotation);
  return { x: r.x * d.width, y: r.y * d.height, w: r.w * d.width, h: r.h * d.height };
}

/** Pixel box inside the displayed page → normalised box in unrotated page space (e.g. a drawn rectangle). */
export function pixelToNorm(b: Box, size: Size, zoom: number, rotation: Rotation = 0): Box {
  const d = displaySize(size, zoom, rotation);
  if (d.width <= 0 || d.height <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  return unrotateBox({ x: b.x / d.width, y: b.y / d.height, w: b.w / d.width, h: b.h / d.height }, rotation);
}

/** Pixel point inside the displayed page → normalised point (unrotated page space), clamped to the page. */
export function pixelToNormPoint(p: Point, size: Size, zoom: number, rotation: Rotation = 0): Point {
  const d = displaySize(size, zoom, rotation);
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return unrotatePoint({ x: clamp(p.x / d.width), y: clamp(p.y / d.height) }, rotation);
}

/** Smallest box containing every box (normalised or pixel); null for none. */
export function unionBox(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ------------------------------------------------------------------ vertical page layout (virtualisation) */

export interface PageSlot {
  /** 1-based page number. */
  page: number;
  /** Top of the page box from the top of the scroll content, px. */
  top: number;
  width: number;
  height: number;
}

export interface PageLayout {
  slots: PageSlot[];
  /** Height of the whole scroll content, px. */
  totalHeight: number;
  /** Widest page box, px (the content width). */
  maxWidth: number;
}

/**
 * Stacks pages vertically: `padding` above the first page and below the last, `gap` between pages.
 * `sizeOf(page)` gives the CSS size at zoom 1 (unknown pages use a placeholder size).
 */
export function layoutPages(
  pageCount: number,
  sizeOf: (page: number) => Size,
  zoom: number,
  rotation: Rotation = 0,
  gap = 16,
  padding = 16,
): PageLayout {
  const slots: PageSlot[] = [];
  let top = padding;
  let maxWidth = 0;
  for (let page = 1; page <= pageCount; page++) {
    const d = displaySize(sizeOf(page), zoom, rotation);
    const width = Math.round(d.width);
    const height = Math.round(d.height);
    slots.push({ page, top, width, height });
    maxWidth = Math.max(maxWidth, width);
    top += height + gap;
  }
  const totalHeight = pageCount > 0 ? top - gap + padding : 0;
  return { slots, totalHeight, maxWidth };
}

/** First slot whose bottom is below `y` (binary search); the last slot when `y` is past the end. */
function slotIndexAt(layout: PageLayout, y: number): number {
  const { slots } = layout;
  let lo = 0;
  let hi = slots.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const s = slots[mid]!;
    if (s.top + s.height < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Pages to render for a viewport: those intersecting `[scrollTop, scrollTop + viewportHeight]` plus `buffer` pages
 * on each side. Returns 1-based `[first, last]`, or null for an empty document.
 */
export function visibleRange(layout: PageLayout, scrollTop: number, viewportHeight: number, buffer = 1): [number, number] | null {
  const n = layout.slots.length;
  if (n === 0) return null;
  const first = slotIndexAt(layout, scrollTop);
  let last = first;
  const bottom = scrollTop + viewportHeight;
  while (last + 1 < n && layout.slots[last + 1]!.top < bottom) last++;
  return [Math.max(1, first + 1 - buffer), Math.min(n, last + 1 + buffer)];
}

/**
 * The "current" page for a scroll position: the page under a line one third down the viewport (the reading
 * line), so a page becomes current once it fills most of the view.
 */
export function currentPageAt(layout: PageLayout, scrollTop: number, viewportHeight: number): number {
  if (layout.slots.length === 0) return 1;
  const line = scrollTop + viewportHeight / 3;
  const i = slotIndexAt(layout, line);
  const s = layout.slots[i]!;
  // In the gap above page i+1, the reading line still belongs to page i.
  return line < s.top && i > 0 ? i : i + 1;
}

/** Scroll offset that brings `page` to the top of the viewport (minus `margin`), optionally at a normalised y. */
export function scrollTopFor(layout: PageLayout, page: number, margin = 8, yInPage = 0): number {
  const s = layout.slots[Math.min(Math.max(page, 1), layout.slots.length) - 1];
  if (!s) return 0;
  return Math.max(0, s.top + yInPage * s.height - margin);
}
