/**
 * Records-management fragments shared by document and list representations (Phase 14).
 * See docs/planning/phase14-interfaces.md §3: `holds`, `isRecord`, `actions` and the reason codes the UI translates.
 */
import { z } from 'zod';

export const HoldRefSchema = z.object({ id: z.uuid(), name: z.string() }).meta({ id: 'HoldRef' });
export type HoldRef = z.infer<typeof HoldRefSchema>;

/**
 * Why a lifecycle action is refused, as a code plus parameters (the UI translates it):
 * `LEGAL_HOLD_ACTIVE` with the names of the active holds ("Under legal hold: Case 2026-17"),
 * `RECORD_FROZEN` ("Record: content frozen"), `DISPOSED` ("Disposed: content destroyed", Phase 15).
 */
export const ActionReasonSchema = z
  .discriminatedUnion('code', [
    z.object({ code: z.literal('LEGAL_HOLD_ACTIVE'), holds: z.array(HoldRefSchema) }),
    z.object({ code: z.literal('RECORD_FROZEN') }),
    z.object({ code: z.literal('DISPOSED') }),
  ])
  .meta({ id: 'ActionReason' });
export type ActionReason = z.infer<typeof ActionReasonSchema>;

export const ActionStateSchema = z
  .object({ allowed: z.boolean(), reason: ActionReasonSchema.nullable() })
  .meta({ id: 'ActionState' });
export type ActionState = z.infer<typeof ActionStateSchema>;

/**
 * Records/hold guards per action, independent of the caller's ACL rights (those stay in `rights`): an action is
 * enabled in the UI when the right is held AND `actions.<action>.allowed`.
 */
export const DocumentActionsSchema = z
  .object({
    delete: ActionStateSchema,
    checkOut: ActionStateSchema,
    checkIn: ActionStateSchema,
    editContent: ActionStateSchema,
    editMetadata: ActionStateSchema,
    redact: ActionStateSchema,
    restoreVersion: ActionStateSchema,
  })
  .meta({ id: 'DocumentActions' });
export type DocumentActions = z.infer<typeof DocumentActionsSchema>;
