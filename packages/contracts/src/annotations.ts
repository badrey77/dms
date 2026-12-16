/**
 * Annotations (T6.01, D-18, D-19) and the stamp catalogue (T6.02). An annotation belongs to a document version and a
 * page; geometry is `{page, x, y, w, h}` normalized 0-1 in the unrotated page space (UI §3). Highlights may add `rects`
 * (one per text line). Redaction marks are annotations of type `redaction` (status `pending` until burn-in, Phase 11).
 */
import { z } from 'zod';
import { UserSummarySchema } from './iam.js';

export const ANNOTATION_TYPES = ['highlight', 'note', 'stamp', 'rectangle', 'redaction'] as const;
export const AnnotationTypeSchema = z.enum(ANNOTATION_TYPES).meta({ id: 'AnnotationType' });
export type AnnotationType = z.infer<typeof AnnotationTypeSchema>;

/** `pending`: a redaction mark waiting for burn-in; `applied`: burned in (immutable); `active`: every other type. */
export const AnnotationStatusSchema = z.enum(['active', 'pending', 'applied']).meta({ id: 'AnnotationStatus' });
export type AnnotationStatus = z.infer<typeof AnnotationStatusSchema>;

export const REDACTION_REASONS = ['pii', 'financial', 'health', 'legal', 'confidential', 'other'] as const;
export const RedactionReasonSchema = z.enum(REDACTION_REASONS).meta({ id: 'RedactionReason' });
export type RedactionReason = z.infer<typeof RedactionReasonSchema>;

export const MAX_HIGHLIGHT_RECTS = 200;
const EPS = 1e-6;
const unit = z.number().min(0).max(1);
const size = z.number().gt(0).max(1);
const fits = (r: { x: number; y: number; w: number; h: number }) => r.x + r.w <= 1 + EPS && r.y + r.h <= 1 + EPS;

export const AnnotationRectSchema = z
  .object({ x: unit, y: unit, w: size, h: size })
  .refine(fits, 'The rectangle must stay inside the page (x + w <= 1, y + h <= 1)')
  .meta({ id: 'AnnotationRect' });
export type AnnotationRect = z.infer<typeof AnnotationRectSchema>;

/** `{page, x, y, w, h}` = the bounding box; `rects` (highlights only) = one box per text line, all on `page`. */
export const AnnotationGeometrySchema = z
  .object({
    page: z.number().int().min(1).max(100_000),
    x: unit,
    y: unit,
    w: size,
    h: size,
    rects: z.array(AnnotationRectSchema).min(1).max(MAX_HIGHLIGHT_RECTS).optional(),
  })
  .refine(fits, 'The rectangle must stay inside the page (x + w <= 1, y + h <= 1)')
  .meta({ id: 'AnnotationGeometry' });
export type AnnotationGeometry = z.infer<typeof AnnotationGeometrySchema>;

export const AnnotationColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, 'Use a lowercase #rrggbb colour');

// ---- payloads (input) ----
export const HighlightPayloadSchema = z.object({ text: z.string().max(5000).optional() }).meta({ id: 'HighlightPayload' });
export const NotePayloadSchema = z.object({ text: z.string().trim().min(1).max(5000) }).meta({ id: 'NotePayload' });
export const StampPayloadInputSchema = z.object({ stampId: z.uuid() }).meta({ id: 'StampPayloadInput' });
export const RectanglePayloadSchema = z.object({}).meta({ id: 'RectanglePayload' });
export const RedactionPayloadSchema = z
  .object({ reasonCode: RedactionReasonSchema, comment: z.string().trim().min(1).max(500).optional() })
  .meta({ id: 'RedactionPayload' });
/** What a stamp annotation returns: the stamp id plus a snapshot of its label and colour at stamping time. */
export const StampPayloadSchema = z.object({ stampId: z.uuid(), label: z.string(), color: z.string() }).meta({ id: 'StampPayload' });

// ---- create ----
/** The payload schema each type accepts on create. */
export const ANNOTATION_PAYLOAD_INPUT = {
  highlight: HighlightPayloadSchema,
  note: NotePayloadSchema,
  stamp: StampPayloadInputSchema,
  rectangle: RectanglePayloadSchema,
  redaction: RedactionPayloadSchema,
} as const;

/** Shape of `payload` on create and update; the one allowed for `type` is enforced (400 with `payload.*` paths). */
const PayloadInputSchema = z.union([NotePayloadSchema, StampPayloadInputSchema, RedactionPayloadSchema, HighlightPayloadSchema]);

export const CreateAnnotationSchema = z
  .object({
    type: AnnotationTypeSchema,
    geometry: AnnotationGeometrySchema,
    color: AnnotationColorSchema.optional(),
    /** note: `{text}`; stamp: `{stampId}`; redaction: `{reasonCode, comment?}`; highlight: `{text?}` (the quoted text); rectangle: none. */
    payload: PayloadInputSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const r = ANNOTATION_PAYLOAD_INPUT[v.type].safeParse(v.payload ?? {});
    if (!r.success) for (const i of r.error.issues) ctx.addIssue({ code: 'custom', path: ['payload', ...i.path], message: i.message });
  })
  .meta({ id: 'CreateAnnotation' });
export type CreateAnnotation = z.infer<typeof CreateAnnotationSchema>;

/** `POST` body plus the optional target version (default current; only the current version accepts writes). */
export const CreateAnnotationQuerySchema = z
  .object({ version: z.coerce.number().int().min(1).optional() })
  .meta({ id: 'CreateAnnotationQuery' });

// ---- update (flat PATCH; `type` never changes; the payload is validated against the stored type) ----
export const UpdateAnnotationSchema = z
  .object({
    geometry: AnnotationGeometrySchema.optional(),
    /** `null` clears the colour. */
    color: AnnotationColorSchema.nullable().optional(),
    payload: PayloadInputSchema.optional(),
  })
  .refine((v) => v.geometry !== undefined || v.color !== undefined || v.payload !== undefined, 'Nothing to change')
  .meta({ id: 'UpdateAnnotation' });
export type UpdateAnnotation = z.infer<typeof UpdateAnnotationSchema>;

// ---- read ----
const readBase = {
  id: z.uuid(),
  documentId: z.uuid(),
  versionNo: z.number().int(),
  /** = geometry.page, for sorting and filtering. */
  page: z.number().int(),
  status: AnnotationStatusSchema,
  geometry: AnnotationGeometrySchema,
  color: z.string().nullable(),
  author: UserSummarySchema.nullable(),
  /** The caller may edit and delete it (author or MANAGE_ACL; redactions also need REDACT). */
  canEdit: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  /** ETag = `W/"<rowVersion>"`; send it as If-Match on PATCH. */
  rowVersion: z.number().int(),
};

export const AnnotationSchema = z
  .object({
    ...readBase,
    type: AnnotationTypeSchema,
    /** note: `{text}`; stamp: `{stampId, label, color}` (snapshot); redaction: `{reasonCode, comment?}`; highlight: `{text?}`; rectangle: `{}`. */
    payload: z.union([StampPayloadSchema, RedactionPayloadSchema, NotePayloadSchema, HighlightPayloadSchema]),
  })
  .meta({ id: 'Annotation' });
export type Annotation = z.infer<typeof AnnotationSchema>;

export const AnnotationListQuerySchema = z
  .object({
    version: z.coerce.number().int().min(1).optional(),
    /** Comma-separated types, e.g. `type=note,highlight`. */
    type: z
      .string()
      .transform((s) => s.split(',').map((t) => t.trim()).filter(Boolean))
      .pipe(z.array(AnnotationTypeSchema).min(1).max(5))
      .optional(),
    page: z.coerce.number().int().min(1).optional(),
  })
  .meta({ id: 'AnnotationListQuery' });
export type AnnotationListQuery = z.infer<typeof AnnotationListQuerySchema>;

export const AnnotationListSchema = z
  .object({
    versionNo: z.number().int(),
    /** Writes (create, edit, delete) are only accepted on the current version. */
    isCurrent: z.boolean(),
    items: z.array(AnnotationSchema),
  })
  .meta({ id: 'AnnotationList' });
export type AnnotationList = z.infer<typeof AnnotationListSchema>;

export const AnnotationIdParamSchema = z.object({ id: z.uuid(), aid: z.uuid() });

// ---- stamps (T6.02) ----
export const StampSchema = z
  .object({
    id: z.uuid(),
    label: z.string(),
    color: z.string(),
    sortOrder: z.number().int(),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Stamp' });
export type Stamp = z.infer<typeof StampSchema>;

export const StampListSchema = z.object({ items: z.array(StampSchema) }).meta({ id: 'StampList' });
export type StampList = z.infer<typeof StampListSchema>;

export const CreateStampSchema = z
  .object({
    label: z.string().trim().min(1).max(40),
    color: AnnotationColorSchema,
    sortOrder: z.number().int().min(0).max(100_000).optional(),
  })
  .meta({ id: 'CreateStamp' });
export type CreateStamp = z.infer<typeof CreateStampSchema>;

export const UpdateStampSchema = z
  .object({
    label: z.string().trim().min(1).max(40).optional(),
    color: AnnotationColorSchema.optional(),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
  .meta({ id: 'UpdateStamp' });
export type UpdateStamp = z.infer<typeof UpdateStampSchema>;

export const StampIdParamSchema = z.object({ id: z.uuid() });
