import type { Annotation, AnnotationType, RedactionReason } from '@dms/api-client';
import type { IconName } from '@dms/ui';
import type { Box } from '@dms/viewer-core';

/** The viewer's annotation tools; `redaction` is the Redact tool (REDACT right). */
export type Tool = 'select' | 'highlight' | 'note' | 'stamp' | 'rectangle' | 'redaction';

export const TOOL_ICONS: Record<Tool, IconName> = {
  select: 'cursor',
  highlight: 'highlighter',
  note: 'note',
  stamp: 'stamp',
  rectangle: 'square',
  redaction: 'redact',
};

export const ANNOTATION_TYPES: readonly AnnotationType[] = [
  'highlight',
  'note',
  'stamp',
  'rectangle',
  'redaction',
];

export const REDACTION_REASONS: readonly RedactionReason[] = [
  'pii',
  'financial',
  'health',
  'legal',
  'confidential',
  'other',
];

/** Default sizes (normalised, US Letter proportions) of marks placed with a click or the keyboard. */
export const DEFAULT_SIZE: Record<
  'note' | 'stamp' | 'rectangle' | 'redaction' | 'highlight',
  { w: number; h: number }
> = {
  note: { w: 0.04, h: 0.03 },
  stamp: { w: 0.22, h: 0.055 },
  rectangle: { w: 0.3, h: 0.08 },
  redaction: { w: 0.3, h: 0.04 },
  highlight: { w: 0.3, h: 0.025 },
};

export const DEFAULT_COLORS = {
  rectangle: '#2563eb',
  note: '#ffe98a',
  highlight: '#ffe98a',
} as const;

export const boxOf = (a: Annotation): Box => ({
  x: a.geometry.x,
  y: a.geometry.y,
  w: a.geometry.w,
  h: a.geometry.h,
});

const payloadOf = (a: Annotation) => a.payload as unknown as Record<string, unknown>;

/** Text of a note or highlight, label of a stamp, reason code of a redaction mark. */
export function annotationText(a: Annotation): string {
  const p = payloadOf(a);
  if (a.type === 'stamp') return String(p.label ?? '');
  if (a.type === 'redaction') return String(p.reasonCode ?? '');
  return typeof p.text === 'string' ? p.text : '';
}

export const redactionComment = (a: Annotation): string =>
  typeof payloadOf(a).comment === 'string' ? (payloadOf(a).comment as string) : '';

/** True for the annotations a viewer may click (everything but a hidden type is shown). */
export const isApplied = (a: Annotation) => a.type === 'redaction' && a.status === 'applied';
export const isPending = (a: Annotation) => a.type === 'redaction' && a.status === 'pending';
