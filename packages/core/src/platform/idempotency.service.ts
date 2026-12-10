import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { sql } from '@dms/db';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from './database.js';
import { AppError } from './errors.js';

export interface IdempotencyRequest {
  method: string;
  /** Route template, e.g. `/api/v1/documents/:id/checkin`. */
  route: string;
  key: string;
  /** See {@link requestHash}. */
  requestHash: string;
}

export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export type IdempotencyBegin = { kind: 'new'; id: string } | { kind: 'replay'; response: StoredResponse };

/** Stable hash of what makes two requests "the same": method, route, params, query and body (key order ignored). */
export function requestHash(parts: { method: string; route: string; params?: unknown; query?: unknown; body?: unknown }): string {
  return createHash('sha256').update(canonicalJson(parts)).digest('hex');
}

function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

/**
 * Idempotency-Key store (T1.08, CONC §4): one row per (principal, method, route, key), kept 24 h.
 * `begin` claims the key (or returns the stored response to replay); `complete` stores the response;
 * `abandon` frees the key after a failure so the client can retry with the same key.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
  ) {}

  async begin(req: IdempotencyRequest): Promise<IdempotencyBegin> {
    const principal = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await trx
        .deleteFrom('idempotency_key')
        .where('principal_id', '=', principal.userId)
        .where('method', '=', req.method)
        .where('route', '=', req.route)
        .where('key', '=', req.key)
        .where('expires_at', '<=', sql<Date>`now()`)
        .execute();
      const id = newId();
      const inserted = await trx
        .insertInto('idempotency_key')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id,
          principal_id: principal.userId,
          method: req.method,
          route: req.route,
          key: req.key,
          request_hash: req.requestHash,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'principal_id', 'method', 'route', 'key']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) return { kind: 'new', id };
      const existing = await trx
        .selectFrom('idempotency_key')
        .select(['request_hash', 'state', 'response_status', 'response_headers', 'response_body'])
        .where('principal_id', '=', principal.userId)
        .where('method', '=', req.method)
        .where('route', '=', req.route)
        .where('key', '=', req.key)
        .executeTakeFirstOrThrow();
      if (existing.request_hash !== req.requestHash) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request');
      }
      if (existing.state !== 'completed' || existing.response_status === null) {
        throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still in progress');
      }
      return {
        kind: 'replay',
        response: { status: existing.response_status, headers: (existing.response_headers ?? {}) as Record<string, string>, body: existing.response_body },
      };
    });
  }

  async complete(id: string, res: StoredResponse): Promise<void> {
    await this.db.tx((trx) =>
      trx
        .updateTable('idempotency_key')
        .set({
          state: 'completed',
          response_status: res.status,
          response_headers: JSON.stringify(res.headers),
          response_body: JSON.stringify(res.body ?? null),
        })
        .where('id', '=', id)
        .execute(),
    );
  }

  async abandon(id: string): Promise<void> {
    await this.db.tx((trx) => trx.deleteFrom('idempotency_key').where('id', '=', id).execute());
  }
}
