/**
 * Annotation events (CORE, Phase 6; D-18, D-19). Thin payloads: consumers (later: search, redaction burn-in in
 * Phase 11) re-read annotations through the API. `aggregateId` = the annotation id; the document id travels in
 * the envelope's `documentId` too.
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

const AnnotationPayload = z.object({
  annotationId: z.uuid(),
  documentId: z.uuid(),
  versionId: z.uuid(),
  versionNo: z.number().int(),
  type: z.enum(['highlight', 'note', 'stamp', 'rectangle', 'redaction']),
  page: z.number().int().min(1),
});

export const AnnotationCreated = defineEvent({ type: 'annotation.created', version: 1, aggregateType: 'annotation', payload: AnnotationPayload });
export const AnnotationUpdated = defineEvent({ type: 'annotation.updated', version: 1, aggregateType: 'annotation', payload: AnnotationPayload });
export const AnnotationDeleted = defineEvent({ type: 'annotation.deleted', version: 1, aggregateType: 'annotation', payload: AnnotationPayload });

export const ANNOTATION_EVENTS = [AnnotationCreated, AnnotationUpdated, AnnotationDeleted] as const;
