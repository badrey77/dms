import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { createEvent, type EventActor, type EventDefinition, type EventEnvelope } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { OutboxWriter } from '@dms/events';
import { RequestContext } from '../context/request-context.js';

export interface EmitInput<P> {
  aggregateId: string;
  payload: P;
  documentId?: string;
  /** Defaults to the request principal, else `system`. */
  actor?: Omit<EventActor, 'onBehalfOf'> & { onBehalfOf?: string | null };
}

/**
 * Outbox write side (T1.04): `emit(trx, Def, …)` builds an envelope validated against the event registry and
 * inserts it in the caller's transaction. tenantId is the transaction's tenant (works in jobs too).
 */
@Injectable()
export class OutboxService {
  readonly #writer = new OutboxWriter();

  constructor(private readonly ctx: RequestContext) {}

  async emit<D extends EventDefinition>(trx: Tx, def: D, input: EmitInput<z.infer<D['payload']>>): Promise<EventEnvelope<z.infer<D['payload']>>> {
    const r = await sql<{ t: string | null }>`select app_current_tenant()::text as t`.execute(trx);
    const tenantId = r.rows[0]?.t ?? null;
    const p = this.ctx.principal;
    const traceparent = this.ctx.client.traceparent;
    const env = createEvent(def, {
      tenantId,
      actor: input.actor
        ? { type: input.actor.type, id: input.actor.id, ...(input.actor.onBehalfOf ? { onBehalfOf: input.actor.onBehalfOf } : {}) }
        : p
          ? { type: 'user', id: p.userId }
          : { type: 'system', id: null },
      aggregateId: input.aggregateId,
      payload: input.payload,
      ...(input.documentId ? { documentId: input.documentId } : {}),
      traceContext: traceparent ? { traceparent } : {},
    });
    await this.#writer.write(trx, env);
    return env;
  }
}
