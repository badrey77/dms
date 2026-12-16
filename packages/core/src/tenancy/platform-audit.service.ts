import { Injectable } from '@nestjs/common';
import type { PlatformTx } from '@dms/db/platform';
import { RequestContext } from '../context/request-context.js';
import { PlatformDbService } from './platform-db.js';

export interface PlatformAuditInput {
  actorType?: 'platform_operator' | 'system' | 'cli';
  actorId?: string | null;
  action: string;
  tenantId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, unknown>;
}

export interface PlatformAuditRow {
  id: number;
  occurredAt: Date;
  actorType: string;
  actorId: string | null;
  action: string;
  tenantId: string | null;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
}

/**
 * `platform_audit_event` (D-37, T7.01): every mutating platform route and every provisioning, suspension,
 * metering and support-access action is recorded here, in the transaction of the change when one is given.
 * The actor defaults to the authenticated operator of the request.
 */
@Injectable()
export class PlatformAuditService {
  constructor(
    private readonly platform: PlatformDbService,
    private readonly ctx: RequestContext,
  ) {}

  async record(trx: PlatformTx | undefined, e: PlatformAuditInput): Promise<void> {
    const op = this.ctx.operator;
    const row = {
      actor_type: e.actorType ?? (op ? 'platform_operator' : 'system'),
      actor_id: e.actorId !== undefined ? e.actorId : (op?.subject ?? null),
      action: e.action,
      tenant_id: e.tenantId ?? null,
      target_type: e.targetType ?? null,
      target_id: e.targetId ?? null,
      details: JSON.stringify({ ...(op ? { operator: op.name } : {}), ...(e.details ?? {}) }),
      request_id: this.ctx.requestId ?? null,
    };
    if (trx) await trx.insertInto('platform_audit_event').values(row).execute();
    else await this.platform.platformTx((t) => t.insertInto('platform_audit_event').values(row).execute());
  }

  async list(opts: { tenantId?: string; limit: number; beforeId?: number }): Promise<PlatformAuditRow[]> {
    const rows = await this.platform.platformTx((trx) => {
      let q = trx.selectFrom('platform_audit_event').selectAll().orderBy('id', 'desc').limit(opts.limit);
      if (opts.tenantId) q = q.where('tenant_id', '=', opts.tenantId);
      if (opts.beforeId) q = q.where('id', '<', String(opts.beforeId));
      return q.execute();
    });
    return rows.map((r) => ({
      id: Number(r.id),
      occurredAt: r.occurred_at,
      actorType: r.actor_type,
      actorId: r.actor_id,
      action: r.action,
      tenantId: r.tenant_id,
      targetType: r.target_type,
      targetId: r.target_id,
      details: (r.details ?? {}) as Record<string, unknown>,
    }));
  }
}
