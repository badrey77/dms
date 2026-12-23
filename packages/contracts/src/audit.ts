/**
 * Audit log API (T2.07, D-11, D-37). `GET /audit` needs the `audit.read` permission (403 PERMISSION_REQUIRED otherwise);
 * every query is itself audited (`audit.queried`). `GET /audit/verify` recomputes the tenant's hash chain.
 */
import { z } from 'zod';
import { PageQuerySchema, cursorPage } from './pagination.js';

const dateTime = () => z.iso.datetime({ offset: true });

export const AuditActorSchema = z
  .object({
    type: z.enum(['user', 'service', 'system', 'platform_operator']),
    id: z.uuid().nullable(),
    /** Users only; null for system actors. */
    displayName: z.string().nullable(),
  })
  .meta({ id: 'AuditActor' });

export const AuditEventSchema = z
  .object({
    id: z.uuid(),
    occurredAt: dateTime(),
    action: z.string(),
    actor: AuditActorSchema,
    onBehalfOf: z.uuid().nullable(),
    resourceType: z.string(),
    resourceId: z.uuid().nullable(),
    documentId: z.uuid().nullable(),
    versionNo: z.number().int().nullable(),
    outcome: z.enum(['success', 'denied', 'error']),
    requestId: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    details: z.record(z.string(), z.unknown()),
    /** Position in the tenant's hash chain; null until the sealer (every few seconds) has sealed the row. */
    sealSeq: z.number().int().nullable(),
  })
  .meta({ id: 'AuditEvent' });
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AuditPageSchema = cursorPage(AuditEventSchema).meta({ id: 'AuditPage' });

export const AuditQuerySchema = PageQuerySchema.extend({
  actorId: z.uuid().optional(),
  /** Exact action, or a prefix ending with `.` (e.g. `document.`). */
  action: z.string().max(100).optional(),
  resourceType: z.string().max(50).optional(),
  resourceId: z.uuid().optional(),
  documentId: z.uuid().optional(),
  outcome: z.enum(['success', 'denied', 'error']).optional(),
  from: dateTime().optional(),
  to: dateTime().optional(),
});
export type AuditQuery = z.infer<typeof AuditQuerySchema>;

export const AuditVerifySchema = z
  .object({
    ok: z.boolean(),
    /** Seals checked. */
    sealed: z.number().int(),
    /** Events not sealed yet (normally the last few seconds). */
    unsealed: z.number().int(),
    headSeq: z.number().int().nullable(),
    headHash: z.string().nullable(),
    /** Same as `sealed` (seals recomputed). */
    checked: z.number().int(),
    /** `mismatch.seq` when not ok, else null. */
    firstBadSeq: z.number().int().nullable(),
    /** First broken link, when not ok. */
    mismatch: z
      .object({ seq: z.number().int(), auditId: z.uuid(), reason: z.enum(['hash_mismatch', 'prev_hash_mismatch', 'event_missing', 'seq_gap']) })
      .nullable(),
  })
  .meta({ id: 'AuditVerify' });
export type AuditVerify = z.infer<typeof AuditVerifySchema>;
