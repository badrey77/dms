import { describe, expect, it } from 'vitest';
import {
  CSS_PX_PER_PT,
  DEFAULT_PAGE_SIZE,
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  currentPageAt,
  displaySize,
  fitPageZoom,
  fitWidthZoom,
  layoutPages,
  nextZoom,
  normToPixel,
  normalizeRotation,
  pixelToNorm,
  pixelToNormPoint,
  rotateBox,
  rotatePoint,
  scrollTopFor,
  sizeFromPoints,
  unionBox,
  unrotateBox,
  unrotatePoint,
  visibleRange,
  type Box,
  type Rotation,
} from './geometry';

const ROTATIONS: Rotation[] = [0, 90, 180, 270];
const LETTER = sizeFromPoints(612, 792);

/** Small deterministic PRNG so the "property" tests are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomBox(r: () => number): Box {
  const x = r() * 0.9;
  const y = r() * 0.9;
  return { x, y, w: r() * (1 - x), h: r() * (1 - y) };
}

const close = (a: Box, b: Box, digits = 9) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
  expect(a.w).toBeCloseTo(b.w, digits);
  expect(a.h).toBeCloseTo(b.h, digits);
};

describe('zoom', () => {
  it('steps up and down, clamps at the ends', () => {
    expect(nextZoom(1, 1)).toBe(1.25);
    expect(nextZoom(1, -1)).toBe(0.75);
    expect(nextZoom(1.1, -1)).toBe(1);
    expect(nextZoom(1.1, 1)).toBe(1.25);
    expect(nextZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(nextZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it('fits the width (rotation-aware) and the whole page', () => {
    expect(fitWidthZoom(LETTER.width + 48, LETTER)).toBeCloseTo(1);
    expect(fitWidthZoom(LETTER.height + 48, LETTER, 90)).toBeCloseTo(1);
    expect(fitWidthZoom(0, LETTER)).toBe(1);
    expect(fitPageZoom({ width: 10_000, height: LETTER.height / 2 + 48 }, LETTER)).toBeCloseTo(0.5);
  });
});

describe('sizes and rotation', () => {
  it('converts PDF points to CSS px (96/72)', () => {
    expect(LETTER).toEqual({ width: 612 * CSS_PX_PER_PT, height: 792 * CSS_PX_PER_PT });
    expect(LETTER.width).toBe(816);
    expect(DEFAULT_PAGE_SIZE.width).toBe(816);
  });

  it('swaps width and height when sideways', () => {
    expect(displaySize(LETTER, 2, 0)).toEqual({ width: 1632, height: 2112 });
    expect(displaySize(LETTER, 2, 90)).toEqual({ width: 2112, height: 1632 });
    expect(displaySize(LETTER, 2, 180)).toEqual({ width: 1632, height: 2112 });
    expect(displaySize(LETTER, 2, 270)).toEqual({ width: 2112, height: 1632 });
  });

  it('normalises any angle to a quarter turn', () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(-180)).toBe(180);
    expect(normalizeRotation(89)).toBe(90);
  });

  it('rotates corners clockwise like CSS rotate()', () => {
    // Top-left of the page goes to the top-right of the view at 90°, bottom-right at 180°, bottom-left at 270°.
    expect(rotatePoint({ x: 0, y: 0 }, 90)).toEqual({ x: 1, y: 0 });
    expect(rotatePoint({ x: 0, y: 0 }, 180)).toEqual({ x: 1, y: 1 });
    expect(rotatePoint({ x: 0, y: 0 }, 270)).toEqual({ x: 0, y: 1 });
    expect(rotateBox({ x: 0, y: 0, w: 0.5, h: 0.25 }, 90)).toEqual({ x: 0.75, y: 0, w: 0.25, h: 0.5 });
  });

  it('property: rotate/unrotate and normToPixel/pixelToNorm are inverses for every rotation and zoom', () => {
    const r = rng(42);
    for (let i = 0; i < 400; i++) {
      const rotation = ROTATIONS[i % 4]!;
      const zoom = 0.25 + r() * 3.75;
      const size = { width: 300 + r() * 1200, height: 300 + r() * 1200 };
      const b = randomBox(r);
      const p = { x: r(), y: r() };
      expect(unrotatePoint(rotatePoint(p, rotation), rotation).x).toBeCloseTo(p.x, 9);
      expect(unrotatePoint(rotatePoint(p, rotation), rotation).y).toBeCloseTo(p.y, 9);
      close(unrotateBox(rotateBox(b, rotation), rotation), b);
      close(pixelToNorm(normToPixel(b, size, zoom, rotation), size, zoom, rotation), b);
    }
  });

  it('property: pixel boxes stay inside the displayed page and keep their area', () => {
    const r = rng(7);
    for (let i = 0; i < 400; i++) {
      const rotation = ROTATIONS[i % 4]!;
      const zoom = 0.5 + r() * 2;
      const b = randomBox(r);
      const d = displaySize(LETTER, zoom, rotation);
      const px = normToPixel(b, LETTER, zoom, rotation);
      expect(px.x).toBeGreaterThanOrEqual(-1e-9);
      expect(px.y).toBeGreaterThanOrEqual(-1e-9);
      expect(px.x + px.w).toBeLessThanOrEqual(d.width + 1e-6);
      expect(px.y + px.h).toBeLessThanOrEqual(d.height + 1e-6);
      expect(px.w * px.h).toBeCloseTo(b.w * b.h * d.width * d.height, 3);
    }
  });

  it('maps a click to a normalised point, clamped to the page', () => {
    expect(pixelToNormPoint({ x: 408, y: 528 }, LETTER, 1, 0)).toEqual({ x: 0.5, y: 0.5 });
    expect(pixelToNormPoint({ x: -5, y: 99_999 }, LETTER, 1, 0)).toEqual({ x: 0, y: 1 });
    // Top-right of a 90° view is the top-left of the page.
    const p = pixelToNormPoint({ x: 1056, y: 0 }, LETTER, 1, 90);
    expect(p.x).toBeCloseTo(0);
    expect(p.y).toBeCloseTo(0);
  });

  it('unions boxes', () => {
    expect(unionBox([])).toBeNull();
    close(unionBox([{ x: 0.1, y: 0.2, w: 0.1, h: 0.1 }, { x: 0.5, y: 0.1, w: 0.1, h: 0.05 }])!, { x: 0.1, y: 0.1, w: 0.5, h: 0.2 });
  });
});

describe('page layout and virtualisation', () => {
  const layout = layoutPages(120, () => LETTER, 1, 0, 16, 16);

  it('stacks pages with gaps and padding', () => {
    expect(layout.slots).toHaveLength(120);
    expect(layout.slots[0]).toEqual({ page: 1, top: 16, width: 816, height: 1056 });
    expect(layout.slots[1]!.top).toBe(16 + 1056 + 16);
    expect(layout.totalHeight).toBe(16 + 120 * 1056 + 119 * 16 + 16);
    expect(layout.maxWidth).toBe(816);
    expect(layoutPages(0, () => LETTER, 1).totalHeight).toBe(0);
  });

  it('uses each page size and the rotation', () => {
    const mixed = layoutPages(2, (p) => (p === 1 ? LETTER : { width: 1056, height: 816 }), 0.5, 90);
    expect(mixed.slots[0]).toMatchObject({ width: 528, height: 408 });
    expect(mixed.slots[1]).toMatchObject({ width: 408, height: 528 });
    expect(mixed.maxWidth).toBe(528);
  });

  it('renders only the visible pages plus a buffer', () => {
    expect(visibleRange(layout, 0, 800, 1)).toEqual([1, 2]);
    expect(visibleRange(layout, 0, 1200, 1)).toEqual([1, 3]);
    const top100 = scrollTopFor(layout, 100, 0);
    expect(visibleRange(layout, top100, 900, 1)).toEqual([99, 101]);
    expect(visibleRange(layout, layout.totalHeight, 900, 2)).toEqual([118, 120]);
    expect(visibleRange(layoutPages(0, () => LETTER, 1), 0, 100)).toBeNull();
  });

  it('property: the visible range always covers the viewport and never exceeds a few pages', () => {
    const r = rng(3);
    for (let i = 0; i < 300; i++) {
      const zoom = 0.25 + r() * 2.75;
      const l = layoutPages(120, () => LETTER, zoom);
      const vh = 400 + r() * 800;
      const top = r() * Math.max(0, l.totalHeight - vh);
      const [first, last] = visibleRange(l, top, vh, 1)!;
      for (const s of l.slots) {
        const intersects = s.top < top + vh && s.top + s.height > top;
        if (intersects) {
          expect(s.page).toBeGreaterThanOrEqual(first);
          expect(s.page).toBeLessThanOrEqual(last);
        }
      }
      const pagesInView = Math.ceil(vh / (l.slots[0]!.height + 16)) + 1;
      expect(last - first + 1).toBeLessThanOrEqual(pagesInView + 2);
    }
  });

  it('knows the current page from the reading line and scrolls to a page', () => {
    expect(currentPageAt(layout, 0, 900)).toBe(1);
    expect(currentPageAt(layout, scrollTopFor(layout, 100), 900)).toBe(100);
    expect(currentPageAt(layout, layout.totalHeight, 900)).toBe(120);
    expect(scrollTopFor(layout, 1)).toBe(8);
    expect(scrollTopFor(layout, 2, 0, 0.5)).toBe(layout.slots[1]!.top + 528);
    expect(scrollTopFor(layout, 999, 0)).toBe(layout.slots[119]!.top);
  });
});
