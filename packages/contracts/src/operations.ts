/** Bulk operations (T6.03): `POST /operations` queues a job, `GET /operations/{id}` reports per-item results. */
import { z } from 'zod';

export const MAX_OPERATION_ITEMS = 500;

export const OperationTypeSchema = z.enum(['move', 'trash', 'purge']).meta({ id: 'OperationType' });
export type OperationType = z.infer<typeof OperationTypeSchema>;

/** `queued` -> `running` -> `done` (all items done), `partial` (some failed) or `failed` (all failed). */
export const OperationStatusSchema = z.enum(['queued', 'running', 'done', 'partial', 'failed']).meta({ id: 'OperationStatus' });
export type OperationStatus = z.infer<typeof OperationStatusSchema>;

export const CreateOperationSchema = z
  .object({
    /** `purge` operations are only made by `POST /trash/purge`. */
    type: z.enum(['move', 'trash']),
    documentIds: z.array(z.uuid()).min(1).max(MAX_OPERATION_ITEMS),
    /** Required for `move`, forbidden for `trash`. */
    targetFolderId: z.uuid().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.type === 'move' && !v.targetFolderId) ctx.addIssue({ code: 'custom', path: ['targetFolderId'], message: 'targetFolderId is required for a move' });
    if (v.type === 'trash' && v.targetFolderId) ctx.addIssue({ code: 'custom', path: ['targetFolderId'], message: 'targetFolderId is only for a move' });
  })
  .meta({ id: 'CreateOperation' });
export type CreateOperation = z.infer<typeof CreateOperationSchema>;

export const OperationAcceptedSchema = z.object({ id: z.uuid(), status: OperationStatusSchema }).meta({ id: 'OperationAccepted' });
export type OperationAccepted = z.infer<typeof OperationAcceptedSchema>;

export const OperationItemSchema = z
  .object({
    documentId: z.uuid(),
    /** `pending` until the job reaches it. */
    status: z.enum(['pending', 'done', 'failed']),
    /** Stable error code of the single-document route (e.g. `LEGAL_HOLD_ACTIVE`, `NOT_FOUND`), when failed. */
    errorCode: z.string().nullable(),
    message: z.string().nullable(),
  })
  .meta({ id: 'OperationItem' });

export const OperationSchema = z
  .object({
    id: z.uuid(),
    type: OperationTypeSchema,
    status: OperationStatusSchema,
    targetFolderId: z.uuid().nullable(),
    counts: z.object({ total: z.number().int(), done: z.number().int(), failed: z.number().int(), pending: z.number().int() }),
    items: z.array(OperationItemSchema),
    createdAt: z.iso.datetime({ offset: true }),
    startedAt: z.iso.datetime({ offset: true }).nullable(),
    finishedAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .meta({ id: 'Operation' });
export type Operation = z.infer<typeof OperationSchema>;

export const OperationIdParamSchema = z.object({ id: z.uuid() });
