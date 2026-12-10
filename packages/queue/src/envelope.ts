import type { QueueDefinition } from './queue-definition.js';

/** What is stored as the pg-boss job `data` (D-34). */
export interface JobEnvelope<P extends object = object> {
  v: 1;
  /** `null` only on `platform: true` queues. */
  tenantId: string | null;
  userId?: string;
  /** W3C trace context of the sender (PIPE §2.6). */
  traceparent?: string;
  payload: P;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown by `send` when a tenant queue gets no tenant, or a platform queue gets one. */
export class TenantContextError extends Error {
  override readonly name = 'TenantContextError';
}

/** A handler throws this to fail the job without retries (routes to the dead-letter queue). */
export class PermanentJobError extends Error {
  override readonly name: string = 'PermanentJobError';
  constructor(
    message: string,
    readonly code?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** A received job whose envelope is unusable; always permanent. */
export class InvalidEnvelopeError extends PermanentJobError {
  override readonly name = 'InvalidEnvelopeError';
}

export interface EnvelopeSendOptions {
  tenantId?: string;
  userId?: string;
  traceparent?: string;
  singletonKey?: string;
}

export interface PreparedSend<P extends object> {
  envelope: JobEnvelope<P>;
  /** Namespaced `<tenantId>:<key>` on tenant queues so singletons never collide across tenants. */
  singletonKey: string | undefined;
  /** pg-boss group (per-tenant concurrency caps, D-34 fairness); undefined on platform queues. */
  groupId: string | undefined;
}

/** Validates tenant rules and payload, and builds the stored envelope. Shared by all adapters. */
export function prepareSend<P extends object>(
  def: QueueDefinition<P>,
  payload: P,
  options: EnvelopeSendOptions,
): PreparedSend<P> {
  const tenantId = options.tenantId;
  if (def.platform) {
    if (tenantId !== undefined) {
      throw new TenantContextError(
        `queue ${def.name} is a platform queue: jobs run outside any tenant; put a tenant id in the payload instead`,
      );
    }
  } else {
    if (!tenantId) throw new TenantContextError(`queue ${def.name} requires tenantId (D-34)`);
    if (!UUID_RE.test(tenantId)) throw new TenantContextError(`tenantId is not a UUID: ${tenantId}`);
  }
  if (options.userId !== undefined && !UUID_RE.test(options.userId)) {
    throw new TenantContextError(`userId is not a UUID: ${options.userId}`);
  }
  const checked = def.parse ? def.parse(payload) : payload;
  const envelope: JobEnvelope<P> = {
    v: 1,
    tenantId: tenantId ?? null,
    ...(options.userId && { userId: options.userId }),
    ...(options.traceparent && { traceparent: options.traceparent }),
    payload: checked,
  };
  const singletonKey =
    options.singletonKey === undefined ? undefined : tenantId ? `${tenantId}:${options.singletonKey}` : options.singletonKey;
  return { envelope, singletonKey, groupId: tenantId };
}

/** Validates a received envelope against its queue; throws `InvalidEnvelopeError`. */
export function openEnvelope<P extends object>(def: QueueDefinition<P>, data: unknown): JobEnvelope<P> {
  const env = data as Partial<JobEnvelope<P>> | null;
  if (!env || typeof env !== 'object' || env.v !== 1 || !('payload' in env)) {
    throw new InvalidEnvelopeError(`job on ${def.name} has no v1 envelope`);
  }
  if (def.platform) {
    if (env.tenantId != null) throw new InvalidEnvelopeError(`platform job on ${def.name} carries a tenantId`);
  } else if (typeof env.tenantId !== 'string' || !UUID_RE.test(env.tenantId)) {
    throw new InvalidEnvelopeError(`job on ${def.name} has no valid tenantId`);
  }
  let payload = env.payload as P;
  if (def.parse) {
    try {
      payload = def.parse(payload);
    } catch (err) {
      throw new InvalidEnvelopeError(`payload of job on ${def.name} failed validation`, 'INVALID_PAYLOAD', { cause: err });
    }
  }
  return {
    v: 1,
    tenantId: env.tenantId ?? null,
    ...(env.userId && { userId: env.userId }),
    ...(env.traceparent && { traceparent: env.traceparent }),
    payload,
  };
}
