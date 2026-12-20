import { z } from 'zod';
import { newId } from '../ids.js';
import { defineEvent, type EventDefinition } from './define.js';
import { eventEnvelopeSchema, type EventActor, type EventEnvelope, type TraceContext } from './envelope.js';
import { REPOSITORY_EVENTS } from './repository.js';
import { PIPE_EVENTS } from './pipeline.js';
import { IAM_EVENTS } from './iam.js';
import { METADATA_EVENTS } from './metadata.js';
import { ANNOTATION_EVENTS } from './annotations.js';
import { REDACTION_EVENTS } from './redaction.js';
import { WORKFLOW_EVENTS } from './workflow.js';
import { TENANCY_EVENTS } from './tenancy.js';

export { defineEvent, type EventDefinition } from './define.js';

// ---- Event catalogue (MASTER_PLAN §3.4). Payload schemas freeze when a consumer starts. ----

export const TenantProvisioned = defineEvent({
  type: 'tenant.provisioned',
  version: 1,
  aggregateType: 'tenant',
  payload: z.object({ tenantId: z.uuid(), slug: z.string(), name: z.string() }),
});

export const UserProvisioned = defineEvent({
  type: 'user.provisioned',
  version: 1,
  aggregateType: 'user',
  payload: z.object({ userId: z.uuid(), source: z.enum(['oidc_login', 'bearer', 'invite']) }),
});

/**
 * Every known event. Each context keeps its definitions in its own file and is spread here
 * (CORE: repository.ts, iam.ts, metadata.ts; PIPE: pipeline.ts).
 */
export const EVENTS = [TenantProvisioned, UserProvisioned, ...REPOSITORY_EVENTS, ...IAM_EVENTS, ...METADATA_EVENTS, ...ANNOTATION_EVENTS, ...REDACTION_EVENTS, ...WORKFLOW_EVENTS, ...TENANCY_EVENTS, ...PIPE_EVENTS] as const;
export type KnownEvent = (typeof EVENTS)[number];
export type KnownEventType = KnownEvent['type'];
export type PayloadOf<T extends KnownEventType> = z.infer<
  Extract<KnownEvent, { type: T }>['payload']
>;

/** Typed registry: lookup by type, validation of whole envelopes. */
export class EventRegistry {
  readonly #defs = new Map<string, EventDefinition>();

  constructor(defs: readonly EventDefinition[] = EVENTS) {
    for (const d of defs) this.register(d);
  }

  register(def: EventDefinition): void {
    if (this.#defs.has(def.type)) throw new Error(`Event ${def.type} registered twice`);
    this.#defs.set(def.type, def);
  }

  get(type: string): EventDefinition | undefined {
    return this.#defs.get(type);
  }

  types(): string[] {
    return [...this.#defs.keys()].sort();
  }

  /** Validate an envelope against its registered payload schema. Throws on unknown types or bad shapes. */
  parse(raw: unknown): EventEnvelope {
    const type = (raw as { type?: unknown })?.type;
    const def = typeof type === 'string' ? this.#defs.get(type) : undefined;
    if (!def) throw new Error(`Unknown event type ${String(type)}`);
    const env = eventEnvelopeSchema(def.payload).parse(raw) as EventEnvelope;
    if (env.version !== def.version)
      throw new Error(`Event ${def.type} v${env.version} is not supported (v${def.version})`);
    if (!def.platform && env.tenantId === null)
      throw new Error(`Event ${def.type} requires a tenantId (D-34)`);
    return env;
  }
}

export interface CreateEventInput<P> {
  tenantId: string | null;
  actor: EventActor;
  aggregateId: string;
  payload: P;
  documentId?: string;
  traceContext?: TraceContext;
  occurredAt?: Date;
}

/** Build a validated envelope for a known event. */
export function createEvent<D extends EventDefinition>(
  def: D,
  input: CreateEventInput<z.infer<D['payload']>>,
): EventEnvelope<z.infer<D['payload']>> {
  if (!def.platform && !input.tenantId)
    throw new Error(`Event ${def.type} requires a tenantId (D-34)`);
  const env: EventEnvelope<z.infer<D['payload']>> = {
    eventId: newId(),
    type: def.type,
    version: def.version,
    occurredAt: (input.occurredAt ?? new Date()).toISOString(),
    tenantId: input.tenantId,
    actor: input.actor,
    aggregate: { type: def.aggregateType, id: input.aggregateId },
    ...(input.documentId ? { documentId: input.documentId } : {}),
    traceContext: input.traceContext ?? {},
    payload: input.payload,
  };
  eventEnvelopeSchema(def.payload).parse(env);
  return env;
}
