import type { Annotation } from '@dms/api-client';
import {
  boxAround,
  dragBox,
  isDrawn,
  lineRects,
  nudgeBox,
  pixelToNormPoint,
  resizeBox,
  round,
  unionBox,
  wordsInBox,
  type Box,
  type Point,
  type Rotation,
  type Size,
} from '@dms/viewer-core';
import { memo, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { usePageText } from '../text';
import { useRedaction } from '../redaction/RedactionContext';
import { useAnnotationsApi, type AnnotationsApi } from './AnnotationsContext';
import { DEFAULT_SIZE, annotationText, boxOf, isApplied, isPending, type Tool } from './model';

export interface AnnotationLayerProps {
  documentId: string;
  versionNo: number;
  page: number;
  /** The page box in CSS px before the view-only rotation (the layer rotates with the page). */
  width: number;
  height: number;
  /** The page's size at zoom 1 and the view zoom and rotation, to turn pointer positions into page fractions. */
  size: Size;
  zoom: number;
  rotation: Rotation;
}

const INK = '#1d2433';
const DANGER = '#b3261e';
const HIGHLIGHT = '#ffe98a';

function describe(a: Annotation, t: (k: string, o?: Record<string, unknown>) => string): string {
  const type = t(`annotations.types.${a.type}`);
  const text = annotationText(a);
  const detail =
    a.type === 'redaction' ? t(`annotations.reasons.${text}`, { defaultValue: text }) : text;
  // The visible "Pending" tag on a mark is part of its name (SC 2.5.3).
  return t('annotations.shapeLabel', { type, detail: detail ? `: ${detail}` : '', page: a.page }) + (isPending(a) ? `, ${t('annotations.pending')}` : '') + (isApplied(a) ? `, ${t('annotations.applied')}` : '');
}

interface ShapeProps {
  a: Annotation;
  api: AnnotationsApi;
  width: number;
  height: number;
  interactive: boolean;
}

function Shape({ a, api, width, height, interactive }: ShapeProps) {
  const { t } = useTranslation();
  // On the original (VIEW_UNREDACTED), an applied mark is only outlined: the page under it must stay readable.
  const redaction = useRedaction();
  const onOriginal = !!redaction && redaction.canViewUnredacted && redaction.selected === 'original';
  const selected = api.selectedId === a.id;
  const b = boxOf(a);
  const x = b.x * width;
  const y = b.y * height;
  const w = b.w * width;
  const h = b.h * height;
  const color = a.color ?? undefined;
  const text = annotationText(a);

  const onKeyDown = (e: KeyboardEvent<SVGGElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      api.select(a.id);
      return;
    }
    if (!a.canEdit) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      api.remove(a);
    } else if (e.key.toLowerCase() === 'e' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      api.edit(a);
    } else if (e.key.startsWith('Arrow') && a.type !== 'highlight') {
      e.preventDefault();
      const step = e.shiftKey ? 0.02 : 0.005;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      api.setBox(a, round(e.altKey ? resizeBox(b, dx, dy) : nudgeBox(b, dx, dy)));
    }
  };

  let body;
  switch (a.type) {
    case 'highlight': {
      const rects = a.geometry.rects?.length ? a.geometry.rects : [b];
      body = rects.map((r, i) => (
        <rect
          key={i}
          x={r.x * width}
          y={r.y * height}
          width={r.w * width}
          height={r.h * height}
          fill={color ?? HIGHLIGHT}
          opacity={0.5}
          style={{ mixBlendMode: 'multiply' }}
        />
      ));
      break;
    }
    case 'rectangle':
      body = (
        <rect
          x={x}
          y={y}
          width={w}
          height={h}
          fill={color ?? '#2563eb'}
          fillOpacity={0.08}
          stroke={color ?? '#2563eb'}
          strokeWidth={2}
        />
      );
      break;
    case 'note':
      body = (
        <>
          <rect
            x={x}
            y={y}
            width={Math.max(w, 16)}
            height={Math.max(h, 16)}
            fill={color ?? HIGHLIGHT}
            stroke={INK}
            strokeWidth={1}
          />
          <path
            d={`M${x + 4} ${y + 6}h${Math.max(w, 16) - 8}M${x + 4} ${y + 10}h${Math.max(w, 16) - 12}`}
            stroke={INK}
            strokeWidth={1}
          />
        </>
      );
      break;
    case 'stamp': {
      const stampColor = String((a.payload as unknown as { color?: string }).color ?? color ?? INK);
      const fontSize = Math.max(6, Math.min(h * 0.55, (w * 0.9) / Math.max(1, text.length * 0.62)));
      body = (
        <>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            fill="#ffffff"
            fillOpacity={0.7}
            stroke={stampColor}
            strokeWidth={3}
            rx={4}
          />
          <text
            x={x + w / 2}
            y={y + h / 2}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={fontSize}
            fontWeight={700}
            fill={stampColor}
            fontFamily="sans-serif"
          >
            {text}
          </text>
        </>
      );
      break;
    }
    case 'redaction': {
      // A pending mark is a hatched, dashed outline: the text under it stays readable until the redactions are applied.
      // An applied mark is read-only: solid on the redacted copy, a see-through outline labelled "Applied" on the original.
      const applied = isApplied(a);
      const solid = applied && !onOriginal;
      body = (
        <>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            fill={solid ? '#111' : applied ? DANGER : `url(#hatch-${a.page})`}
            fillOpacity={applied && !solid ? 0.08 : undefined}
            stroke={DANGER}
            strokeWidth={2}
            strokeDasharray={applied ? undefined : '6 3'}
            data-testid="redaction-box"
            data-solid={solid ? 'true' : undefined}
          />
          {applied && !solid && (
            <text x={x + 4} y={y - 4} fontSize={10} fontWeight={700} fill={DANGER} fontFamily="sans-serif">
              {t('annotations.applied')}
            </text>
          )}
          {isPending(a) && (
            <text
              x={x + 4}
              y={y - 4}
              fontSize={10}
              fontWeight={700}
              fill={DANGER}
              fontFamily="sans-serif"
            >
              {t('annotations.pending')}
            </text>
          )}
        </>
      );
      break;
    }
  }

  return (
    <g
      data-testid="annotation-shape"
      data-type={a.type}
      data-id={a.id}
      data-status={a.status}
      data-selected={selected ? 'true' : undefined}
      role="button"
      tabIndex={interactive ? 0 : -1}
      aria-label={describe(a, t)}
      aria-pressed={selected}
      onClick={() => interactive && api.select(a.id)}
      onFocus={() => interactive && !selected && api.select(a.id)}
      onKeyDown={onKeyDown}
      style={{
        pointerEvents: interactive ? 'all' : 'none',
        outline: 'none',
        cursor: interactive ? 'pointer' : undefined,
      }}
    >
      <title>{text || t(`annotations.types.${a.type}`)}</title>
      {body}
      {selected && (
        <rect
          x={x - 3}
          y={y - 3}
          width={Math.max(w, 16) + 6}
          height={Math.max(h, 16) + 6}
          fill="none"
          stroke={INK}
          strokeWidth={2}
          strokeDasharray="4 2"
          pointerEvents="none"
        />
      )}
      {selected && a.type === 'note' && text && (
        <foreignObject
          x={x}
          y={y + Math.max(h, 16) + 6}
          width={Math.min(240, Math.max(120, width - x))}
          height={80}
          pointerEvents="none"
        >
          <div className="bg-highlight text-ink text-xs p-1.5 border border-ink break-words max-h-20 overflow-hidden">
            {text}
          </div>
        </foreignObject>
      )}
    </g>
  );
}

/**
 * Annotation overlay of one page (T6.40, T6.41): an SVG drawn in the page's own (unrotated) pixels, so it follows
 * zoom and rotation with the page. Marks are positioned from their normalised geometry; with a drawing tool the layer
 * captures the pointer: drag for highlight / rectangle / redaction, click for note / stamp. A highlight snaps to the
 * words under the drag when the page has a text layer. Pointer positions go through `pixelToNormPoint` (zoom and
 * rotation undone), so what is stored is always in unrotated page space (D-19).
 */
export const AnnotationLayer = memo(function AnnotationLayer({
  documentId,
  versionNo,
  page,
  width,
  height,
  size,
  zoom,
  rotation,
}: AnnotationLayerProps) {
  const api = useAnnotationsApi();
  const svg = useRef<SVGSVGElement>(null);
  const start = useRef<Point | null>(null);
  const [draft, setDraft] = useState<Box | null>(null);
  const text = usePageText(documentId, versionNo, page, !!api && api.tool === 'highlight');
  const words = useMemo(
    () => (text.data?.words ?? []).filter((w) => w.t.trim() !== ''),
    [text.data],
  );
  if (!api) return null;

  const drawing = api.tool !== 'select';
  const shapes = api.items.filter((a) => a.page === page && !api.hidden.has(a.type));

  const norm = (e: PointerEvent): Point => {
    const r = svg.current!.getBoundingClientRect();
    return pixelToNormPoint({ x: e.clientX - r.left, y: e.clientY - r.top }, size, zoom, rotation);
  };

  const finish = (tool: Exclude<Tool, 'select'>, box: Box, drawn: boolean, at: Point) => {
    if (tool === 'highlight' && drawn) {
      const picked = wordsInBox(words, box).map((i) => words[i]!);
      if (picked.length) {
        const rects = lineRects(picked);
        api.place('highlight', {
          page,
          box: round(unionBox(rects)!),
          rects,
          text: picked.map((w) => w.t).join(' '),
        });
        return;
      }
    }
    const def = DEFAULT_SIZE[tool];
    const placed =
      tool === 'note' || tool === 'stamp' || !drawn ? boxAround(at, def.w, def.h) : box;
    api.place(tool, { page, box: round(placed) });
  };

  const onPointerDown = (e: PointerEvent<SVGRectElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = norm(e);
    setDraft(null);
  };
  const onPointerMove = (e: PointerEvent<SVGRectElement>) => {
    if (!start.current || api.tool === 'note' || api.tool === 'stamp') return;
    setDraft(dragBox(start.current, norm(e)));
  };
  const onPointerUp = (e: PointerEvent<SVGRectElement>) => {
    const from = start.current;
    start.current = null;
    setDraft(null);
    if (!from || api.tool === 'select') return;
    const to = norm(e);
    const box = dragBox(from, to);
    finish(api.tool, box, isDrawn(box), to);
  };

  const draftBox = draft && isDrawn(draft) ? draft : null;
  return (
    <svg
      ref={svg}
      className="absolute inset-0"
      width={width}
      height={height}
      style={{ pointerEvents: 'none', touchAction: drawing ? 'none' : undefined }}
      data-testid="annotation-layer"
      data-annotation-page={page}
    >
      <defs>
        <pattern
          id={`hatch-${page}`}
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1="0" y1="0" x2="0" y2="8" stroke={DANGER} strokeWidth="2" />
        </pattern>
      </defs>
      {shapes.map((a) => (
        <Shape key={a.id} a={a} api={api} width={width} height={height} interactive={!drawing} />
      ))}
      {draftBox && (
        <rect
          x={draftBox.x * width}
          y={draftBox.y * height}
          width={draftBox.w * width}
          height={draftBox.h * height}
          fill={api.tool === 'redaction' ? `url(#hatch-${page})` : HIGHLIGHT}
          fillOpacity={api.tool === 'highlight' ? 0.5 : 1}
          stroke={api.tool === 'redaction' ? DANGER : INK}
          strokeDasharray="4 3"
          strokeWidth={1.5}
          pointerEvents="none"
        />
      )}
      {drawing && (
        <rect
          data-testid="annotation-capture"
          width={width}
          height={height}
          fill="transparent"
          style={{ pointerEvents: 'all', cursor: 'crosshair' }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        />
      )}
    </svg>
  );
});
