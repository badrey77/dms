import { describe, expect, it } from 'vitest';
import { normToPixel, pixelToNorm } from './geometry';
import { boxAround, dragBox, isDrawn, lineRects, nudgeBox, resizeBox, round, wordsInBox } from './annotation';

describe('annotation geometry', () => {
  it('dragBox accepts any corner order and clamps to the page', () => {
    expect(dragBox({ x: 0.5, y: 0.6 }, { x: 0.2, y: 0.1 })).toEqual({ x: 0.2, y: 0.1, w: 0.3, h: 0.5 });
    expect(dragBox({ x: -0.2, y: 0.5 }, { x: 1.4, y: 0.7 })).toMatchObject({ x: 0, w: 1 });
  });

  it('a tiny drag is a click', () => {
    expect(isDrawn({ x: 0, y: 0, w: 0.001, h: 0.2 })).toBe(false);
    expect(isDrawn({ x: 0, y: 0, w: 0.1, h: 0.1 })).toBe(true);
  });

  it('boxAround keeps the box inside the page', () => {
    expect(boxAround({ x: 0.01, y: 0.99 }, 0.2, 0.1)).toEqual({ x: 0, y: 0.9, w: 0.2, h: 0.1 });
  });

  it('nudge and resize stay inside the page', () => {
    expect(nudgeBox({ x: 0.9, y: 0.1, w: 0.1, h: 0.1 }, 0.5, -0.5)).toEqual({ x: 0.9, y: 0, w: 0.1, h: 0.1 });
    const grown = resizeBox({ x: 0.9, y: 0.9, w: 0.05, h: 0.05 }, 0.5, 0.5);
    expect(grown.x + grown.w).toBeLessThanOrEqual(1.0000001);
    expect(resizeBox({ x: 0, y: 0, w: 0.1, h: 0.1 }, -1, -1).w).toBeGreaterThan(0);
  });

  it('wordsInBox picks words mostly inside the drag', () => {
    const words = [
      { x: 0.1, y: 0.1, w: 0.1, h: 0.02 },
      { x: 0.22, y: 0.1, w: 0.1, h: 0.02 },
      { x: 0.1, y: 0.2, w: 0.1, h: 0.02 },
    ];
    expect(wordsInBox(words, { x: 0.05, y: 0.09, w: 0.3, h: 0.05 })).toEqual([0, 1]);
    expect(wordsInBox(words, { x: 0.0, y: 0.0, w: 0.01, h: 0.01 })).toEqual([]);
  });

  it('lineRects makes one rectangle per line', () => {
    const rects = lineRects([
      { x: 0.1, y: 0.1, w: 0.1, h: 0.02 },
      { x: 0.22, y: 0.1, w: 0.1, h: 0.02 },
      { x: 0.1, y: 0.2, w: 0.1, h: 0.02 },
    ]);
    expect(rects).toEqual([
      { x: 0.1, y: 0.1, w: 0.22, h: 0.02 },
      { x: 0.1, y: 0.2, w: 0.1, h: 0.02 },
    ]);
  });

  it('round keeps x + w within the page', () => {
    const r = round({ x: 0.123456789, y: 0.5, w: 0.876543211, h: 0.1 });
    expect(r.x + r.w).toBeLessThanOrEqual(1);
  });

  it('a box drawn on a rotated, zoomed view maps back to the same page area', () => {
    const size = { width: 600, height: 800 };
    const box = { x: 0.2, y: 0.3, w: 0.25, h: 0.1 };
    for (const rotation of [0, 90, 180, 270] as const) {
      const px = normToPixel(box, size, 1.5, rotation);
      const back = pixelToNorm(px, size, 1.5, rotation);
      expect(back.x).toBeCloseTo(box.x, 6);
      expect(back.y).toBeCloseTo(box.y, 6);
      expect(back.w).toBeCloseTo(box.w, 6);
      expect(back.h).toBeCloseTo(box.h, 6);
    }
  });
});
