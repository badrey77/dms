/**
 * Records management (Phase 14, T14.01-T14.04). See docs/planning/phase14-interfaces.md.
 *
 *   /api/v1/retention-schedules[/{id}]                       CRUD (records.manage)
 *   GET|POST /retention-schedules/{id}/assignments           assign to a template, folder or document
 *   DELETE   /retention-schedules/{id}/assignments/{type}/{targetId}
 *   POST     /retention-schedules/{id}/impact                dry run: how many documents an assignment would affect
 *   GET      /documents/{id}/records                         the Records tab (schedule, source, dates, holds, actions)
 *   POST     /documents/{id}/declare-record                  manageRecords; status active -> retained, content frozen
 *   /api/v1/legal-holds[/{id}]                               CRUD + release + items (records.legal_hold)
 */
import { z } from 'zod';
import { UserSummarySchema } from './iam.js';
import { PageQuerySchema, cursorPage } from './pagination.js';
import { DocumentActionsSchema, HoldRefSchema } from './records-shared.js';
import { DocumentStatusSchema } from './phase1/index.js';

const Iso = z.iso.datetime({ offset: true });

export const RETENTION_TRIGGER_VALUES = ['created', 'filed', 'declared', 'event'] as const;
export const RetentionTriggerSchema = z.enum(RETENTION_TRIGGER_VALUES).meta({ id: 'RetentionTrigger' });
export const RETENTION_ACTION_VALUES = ['destroy', 'review', 'transfer'] as const;
export const RetentionActionSchema = z.enum(RETENTION_ACTION_VALUES).meta({ id: 'RetentionAction' });
export const RetentionTargetTypeSchema = z.enum(['template', 'folder', 'document']).meta({ id: 'RetentionTargetType' });
export type RetentionTargetType = z.infer<typeof RetentionTargetTypeSchema>;

/** ISO 8601 duration with years, months and days only: `P7Y`, `P1Y6M`, `P90D`. */
const PeriodString = z.string().regex(/^P(\d{1,3}Y)?(\d{1,4}M)?(\d{1,5}D)?$/, 'Use an ISO 8601 period of years, months and days, e.g. P7Y or P1Y6M').refine((v) => v !== 'P', 'The period cannot be empty');
const PeriodParts = z.object({ years: z.number().int().min(0).max(999), months: z.number().int().min(0).max(9999), days: z.number().int().min(0).max(99999) });

export const RetentionScheduleSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    trigger: RetentionTriggerSchema,
    period: z.string().describe('ISO 8601, e.g. P7Y'),
    periodParts: PeriodParts,
    action: RetentionActionSchema,
    approvalRequired: z.boolean(),
    assignments: z.object({ templates: z.number().int(), folders: z.number().int(), documents: z.number().int() }),
    createdAt: Iso,
    updatedAt: Iso,
    rowVersion: z.number().int(),
  })
  .meta({ id: 'RetentionSchedule' });
export type RetentionSchedule = z.infer<typeof RetentionScheduleSchema>;

const ScheduleFields = {
  code: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'Letters, digits, dot, dash and underscore; up to 40 characters'),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  trigger: RetentionTriggerSchema,
  action: RetentionActionSchema,
  approvalRequired: z.boolean().default(true),
};
/** `period` as an ISO string, or `periodParts` ({years, months, days}); exactly one of them. */
export const CreateRetentionScheduleSchema = z
  .object({ ...ScheduleFields, period: PeriodString.optional(), periodParts: PeriodParts.optional() })
  .refine((v) => (v.period === undefined) !== (v.periodParts === undefined), { message: 'Send period or periodParts' })
  .meta({ id: 'CreateRetentionSchedule' });
export type CreateRetentionSchedule = z.infer<typeof CreateRetentionScheduleSchema>;

/** The code is permanent. Changing trigger or period recomputes every affected document (job). */
export const UpdateRetentionScheduleSchema = z
  .object({
    name: ScheduleFields.name.optional(),
    description: ScheduleFields.description,
    trigger: RetentionTriggerSchema.optional(),
    period: PeriodString.optional(),
    periodParts: PeriodParts.optional(),
    action: RetentionActionSchema.optional(),
    approvalRequired: z.boolean().optional(),
  })
  .refine((v) => v.period === undefined || v.periodParts === undefined, { message: 'Send period or periodParts, not both' })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' })
  .meta({ id: 'UpdateRetentionSchedule' });
export type UpdateRetentionSchedule = z.infer<typeof UpdateRetentionScheduleSchema>;

export const ListRetentionSchedulesQuerySchema = PageQuerySchema.extend({ q: z.string().trim().min(1).max(100).optional() });
export type ListRetentionSchedulesQuery = z.infer<typeof ListRetentionSchedulesQuerySchema>;
export const RetentionSchedulePageSchema = cursorPage(RetentionScheduleSchema).meta({ id: 'RetentionSchedulePage' });
export type RetentionSchedulePage = z.infer<typeof RetentionSchedulePageSchema>;
export const RetentionScheduleIdParamSchema = z.object({ id: z.uuid() });

export const RetentionAssignmentSchema = z
  .object({
    scheduleId: z.uuid(),
    targetType: RetentionTargetTypeSchema,
    targetId: z.uuid(),
    targetName: z.string().nullable(),
    targetPath: z.string().nullable().describe('Folder display path for folders and documents'),
    createdAt: Iso,
  })
  .meta({ id: 'RetentionAssignment' });
export type RetentionAssignment = z.infer<typeof RetentionAssignmentSchema>;
export const RetentionAssignmentListSchema = z.object({ items: z.array(RetentionAssignmentSchema) }).meta({ id: 'RetentionAssignmentList' });
export type RetentionAssignmentList = z.infer<typeof RetentionAssignmentListSchema>;

export const AssignRetentionSchema = z.object({ targetType: RetentionTargetTypeSchema, targetId: z.uuid() }).meta({ id: 'AssignRetention' });
export type AssignRetention = z.infer<typeof AssignRetentionSchema>;
export const RetentionAssignmentParamSchema = z.object({ id: z.uuid(), targetType: RetentionTargetTypeSchema, targetId: z.uuid() });

/** Result of an assignment: the row, and how many documents the recompute job was queued for. */
export const AssignRetentionResultSchema = RetentionAssignmentSchema.extend({ replacedScheduleId: z.uuid().nullable(), recomputeQueued: z.boolean() }).meta({ id: 'AssignRetentionResult' });
export type AssignRetentionResult = z.infer<typeof AssignRetentionResultSchema>;

export const RetentionImpactSchema = z
  .object({
    scheduleId: z.uuid(),
    targetType: RetentionTargetTypeSchema,
    targetId: z.uuid(),
    inScope: z.number().int().describe('Documents under the target (the template, the folder subtree, or the document)'),
    affected: z.number().int().describe('Of those, documents whose effective schedule would become this one ("affects ~N documents")'),
    changing: z.number().int().describe('Of the affected, documents that have another effective schedule today'),
    overridden: z.number().int().describe('In scope but kept on a nearer assignment (document or nearer folder)'),
    unchanged: z.number().int().describe('In scope and already on this schedule'),
    sample: z.array(z.object({ id: z.uuid(), name: z.string(), folderPath: z.string(), currentScheduleCode: z.string().nullable() })).max(10),
  })
  .meta({ id: 'RetentionImpact' });
export type RetentionImpact = z.infer<typeof RetentionImpactSchema>;

// ---- Records tab ----

export const RetentionInfoSchema = z
  .object({
    schedule: z.object({ id: z.uuid(), code: z.string(), name: z.string(), trigger: RetentionTriggerSchema, period: z.string(), action: RetentionActionSchema, approvalRequired: z.boolean() }),
    source: z.object({ type: RetentionTargetTypeSchema, id: z.uuid(), name: z.string().nullable() }).describe('Where the schedule comes from: the document, a folder (inherited) or the template'),
    startAt: Iso.nullable().describe('Null while the trigger has not happened yet'),
    dueAt: Iso.nullable(),
    awaitingTrigger: z.boolean(),
    computedAt: Iso.nullable(),
  })
  .meta({ id: 'RetentionInfo' });
export type RetentionInfo = z.infer<typeof RetentionInfoSchema>;

export const DocumentRecordsSchema = z
  .object({
    documentId: z.uuid(),
    status: DocumentStatusSchema,
    isRecord: z.boolean(),
    declaredAt: Iso.nullable(),
    declaredBy: UserSummarySchema.nullable(),
    retention: RetentionInfoSchema.nullable().describe('Null when no schedule applies'),
    holds: z.array(HoldRefSchema),
    actions: DocumentActionsSchema,
    canDeclare: z.boolean().describe('The caller holds manageRecords and the document is active and not yet a record'),
    canAssign: z.boolean().describe('The caller may assign a schedule to this document (records.manage and manageRecords)'),
  })
  .meta({ id: 'DocumentRecords' });
export type DocumentRecords = z.infer<typeof DocumentRecordsSchema>;

// ---- legal holds ----

export const HoldScopeSchema = z
  .object({
    folders: z.array(z.object({ id: z.uuid(), recursive: z.boolean().default(true) })).max(50).default([]),
    searches: z.array(z.object({ id: z.uuid() })).max(20).default([]),
    documents: z.array(z.uuid()).max(5000).default([]),
  })
  .refine((s) => s.folders.length + s.searches.length + s.documents.length > 0, { message: 'The scope needs a folder, a saved search or a document' })
  .meta({ id: 'HoldScope' });
export type HoldScope = z.infer<typeof HoldScopeSchema>;

export const LegalHoldSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    status: z.enum(['active', 'released']),
    scope: HoldScopeSchema,
    scopeLabels: z.object({
      folders: z.array(z.object({ id: z.uuid(), name: z.string(), path: z.string(), recursive: z.boolean() })),
      searches: z.array(z.object({ id: z.uuid(), name: z.string() })),
      documents: z.array(z.object({ id: z.uuid(), name: z.string() })),
    }),
    itemCount: z.number().int().describe('Documents held (all of them, whatever the caller may read)'),
    createdBy: UserSummarySchema.nullable(),
    createdAt: Iso,
    releasedAt: Iso.nullable(),
    releasedBy: UserSummarySchema.nullable(),
    releaseReason: z.string().nullable(),
    reconciledAt: Iso.nullable(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'LegalHold' });
export type LegalHold = z.infer<typeof LegalHoldSchema>;

export const CreateLegalHoldSchema = z
  .object({ name: z.string().trim().min(1).max(200), description: z.string().trim().max(4000).nullable().optional(), scope: HoldScopeSchema })
  .meta({ id: 'CreateLegalHold' });
export type CreateLegalHold = z.infer<typeof CreateLegalHoldSchema>;

/** Active holds only. Changing the scope re-materialises the items. */
export const UpdateLegalHoldSchema = z
  .object({ name: z.string().trim().min(1).max(200).optional(), description: z.string().trim().max(4000).nullable().optional(), scope: HoldScopeSchema.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' })
  .meta({ id: 'UpdateLegalHold' });
export type UpdateLegalHold = z.infer<typeof UpdateLegalHoldSchema>;

export const ReleaseLegalHoldSchema = z.object({ reason: z.string().trim().min(1).max(2000) }).meta({ id: 'ReleaseLegalHold' });
export type ReleaseLegalHold = z.infer<typeof ReleaseLegalHoldSchema>;

export const ListLegalHoldsQuerySchema = PageQuerySchema.extend({ status: z.enum(['active', 'released']).optional() });
export type ListLegalHoldsQuery = z.infer<typeof ListLegalHoldsQuerySchema>;
export const LegalHoldPageSchema = cursorPage(LegalHoldSchema).meta({ id: 'LegalHoldPage' });
export type LegalHoldPage = z.infer<typeof LegalHoldPageSchema>;
export const LegalHoldIdParamSchema = z.object({ id: z.uuid() });

export const HeldItemSchema = z
  .object({ documentId: z.uuid(), name: z.string(), folderPath: z.string(), status: DocumentStatusSchema, source: z.enum(['folder', 'search', 'document']), addedAt: Iso })
  .meta({ id: 'HeldItem' });
export type HeldItem = z.infer<typeof HeldItemSchema>;
export const HeldItemPageSchema = z
  .object({ items: z.array(HeldItemSchema), nextCursor: z.string().nullable(), total: z.number().int().describe('All held documents'), hidden: z.number().int().describe('Held documents the caller may not read (not listed)') })
  .meta({ id: 'HeldItemPage' });
export type HeldItemPage = z.infer<typeof HeldItemPageSchema>;

export const ReconcileAcceptedSchema = z.object({ queued: z.boolean(), items: z.number().int().describe('Held documents after the synchronous reconcile') }).meta({ id: 'ReconcileAccepted' });
export type ReconcileAccepted = z.infer<typeof ReconcileAcceptedSchema>;

export const DeclareRecordSchema = z.object({ reason: z.string().trim().max(2000).optional() }).meta({ id: 'DeclareRecord' });
export type DeclareRecord = z.infer<typeof DeclareRecordSchema>;
/** The body is optional. */
export const DeclareRecordBodySchema = z.preprocess((v) => v ?? {}, DeclareRecordSchema);
