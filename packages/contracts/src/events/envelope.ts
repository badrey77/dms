import { z } from 'zod';

/** `<aggregate>.<event_snake_case>`, two segments (D-17). */
export const EVENT_TYPE_RE = /^[a-z][a-z_]*\.[a-z][a-z_]*$/;

export const ActorTypeSchema = z.enum(['user', 'system', 'platform_operator', 'service']);
export type ActorType = z.infer<typeof ActorTypeSchema>;

export const EventActorSchema = z.object({
  type: ActorTypeSchema,
  id: z.string().nullable(),
  /** Set when acting for someone else (delegation, support access). */
  onBehalfOf: z.string().optional(),
});
export type EventActor = z.infer<typeof EventActorSchema>;

/** W3C trace context, so consumers continue the producer's trace. */
export const TraceContextSchema = z.object({
  traceparent: z.string().optional(),
  tracestate: z.string().optional(),
});
export type TraceContext = z.infer<typeof TraceContextSchema>;

/**
 * Domain event envelope (D-17, revised by D-34). Payloads are thin: ids, changed fields and `rowVersion`;
 * consumers re-read state. `tenantId` is mandatory: consumers run inside that tenant (null only for
 * platform-level events such as metering fan-out).
 */
export interface EventEnvelope<T = unknown> {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  tenantId: string | null;
  actor: EventActor;
  aggregate: { type: string; id: string };
  documentId?: string;
  traceContext: TraceContext;
  payload: T;
}

export function eventEnvelopeSchema<P extends z.ZodType>(payload: P) {
  return z.object({
    eventId: z.uuid(),
    type: z.string().regex(EVENT_TYPE_RE),
    version: z.number().int().positive(),
    occurredAt: z.iso.datetime({ offset: true }),
    tenantId: z.uuid().nullable(),
    actor: EventActorSchema,
    aggregate: z.object({ type: z.string().min(1), id: z.string().min(1) }),
    documentId: z.uuid().optional(),
    traceContext: TraceContextSchema,
    payload,
  });
}

/** Envelope with an unvalidated payload, for routing before the payload schema is known. */
export const AnyEventEnvelopeSchema = eventEnvelopeSchema(z.unknown());
