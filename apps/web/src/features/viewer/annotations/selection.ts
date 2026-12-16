import type { PageText } from '@dms/api-client';
import { lineRects, round, unionBox, type Box } from '@dms/viewer-core';
import { pageIndexOf } from '../text';
import type { Placement } from './AnnotationsContext';

/** A selection inside the Text view: the page and `[start, end)` in the page's canonical text (`PageIndex.text`). */
export interface TextSelection {
  page: number;
  start: number;
  end: number;
}

/** Offset of `(node, offset)` inside `line` (characters before it), measured with a Range so inline `<mark>`s count. */
function offsetIn(line: HTMLElement, node: Node, offset: number): number {
  const r = document.createRange();
  r.selectNodeContents(line);
  r.setEnd(node, offset);
  return r.toString().length;
}

function lineOf(node: Node | null): HTMLElement | null {
  const el = node instanceof HTMLElement ? node : node?.parentElement;
  return el?.closest<HTMLElement>('[data-line-start]') ?? null;
}

/**
 * Reads the current DOM selection when it lies in the Text view (`root`): the page it starts on and the character
 * range it covers in that page's canonical text. A selection that runs on to another page stops at the page's end.
 */
export function readTextSelection(root: HTMLElement | null): TextSelection | null {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!root || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const first =
    lineOf(range.startContainer) ?? root.querySelector<HTMLElement>('[data-line-start]');
  if (!first) return null;
  const section = first.closest<HTMLElement>('[data-text-page]');
  const page = Number(section?.dataset.textPage);
  if (!page) return null;
  const startLine = lineOf(range.startContainer);
  const endLine = lineOf(range.endContainer);
  const s = startLine
    ? Number(startLine.dataset.lineStart) +
      offsetIn(startLine, range.startContainer, range.startOffset)
    : 0;
  let e: number;
  if (endLine && endLine.closest('[data-text-page]') === section)
    e = Number(endLine.dataset.lineStart) + offsetIn(endLine, range.endContainer, range.endOffset);
  else e = Number.MAX_SAFE_INTEGER;
  return e > s ? { page, start: s, end: e } : null;
}

/**
 * The placement of a highlight (or note) for a text selection: the words that overlap the range, one rectangle per
 * line, their bounding box and the quoted text. Null when the page has no word boxes.
 */
export function placementFor(selection: TextSelection, text: PageText): Placement | null {
  const index = pageIndexOf(text);
  if (!index.hasBoxes) return null;
  const real = text.words.filter((w) => w.t.trim() !== '');
  const picked: Array<{ box: Box; t: string }> = [];
  index.spans.forEach(([s, e], i) => {
    const w = real[i];
    if (w && s < selection.end && e > selection.start)
      picked.push({ box: { x: w.x, y: w.y, w: w.w, h: w.h }, t: w.t });
  });
  if (picked.length === 0) return null;
  const rects = lineRects(picked.map((p) => p.box));
  return {
    page: selection.page,
    box: round(unionBox(rects)!),
    rects,
    text: picked.map((p) => p.t).join(' '),
  };
}
