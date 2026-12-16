import { Injectable, Logger } from '@nestjs/common';
import type { PlatformOperator } from '../context/request-context.js';
import { newId, type SupportGrant } from '@dms/contracts';
import { sql } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { DatabaseService } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { RequestContext } from '../context/request-context.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.js';

interface GrantRow {
  id: string;
  tenant_id: string;
  requested_by: string;
  requested_by_name: string;
  reason: string;
  status: string;
  requested_at: Date;
  decided_by_name: string | null;
  decided_at: Date | null;
  starts_at: Date | null;
  expires_at: Date | null;
  slug?: string;
}

export interface SupportSession {
  grantId: string;
  userId: string;
  displayName: string;
  expiresAt: Date;
}

/**
 * Support-access grants (T7.07): an operator asks (reason) to read a tenant, a tenant admin approves for a time-box,
 * and until it ends the operator's platform token works on the tenant host, read-only (GET/HEAD), as a regular user
 * of the tenant named "Support: <operator>" with no permissions: ACLs still decide what is visible. Every step is
 * written to `platform_audit_event` and to the tenant's audit log; the session start is audited once per hour.
 */
@Injectable()
export class SupportAccessService {
  readonly #log = new Logger('SupportAccess');
  readonly #sessions = new Map<string, number>();

  constructor(
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly platformAudit: PlatformAuditService,
    private readonly ctx: RequestContext,
  ) {}

  private toDto(r: GrantRow): SupportGrant {
    const expired = r.status === 'approved' && r.expires_at !== null && r.expires_at.getTime() <= Date.now();
    return {
      id: r.id,
      tenantId: r.tenant_id,
      ...(r.slug ? { tenantSlug: r.slug } : {}),
      reason: r.reason,
      status: expired ? 'expired' : (r.status as SupportGrant['status']),
      requestedBy: r.requested_by,
      requestedByName: r.requested_by_name,
      requestedAt: r.requested_at.toISOString(),
      decidedByName: r.decided_by_name,
      decidedAt: r.decided_at?.toISOString() ?? null,
      startsAt: r.starts_at?.toISOString() ?? null,
      expiresAt: r.expires_at?.toISOString() ?? null,
    };
  }

  private async get(id: string, tenantId?: string): Promise<GrantRow> {
    const r = await this.platform.platformTx((trx) => {
      let q = trx.selectFrom('support_access_grant as g').innerJoin('tenant as t', 't.id', 'g.tenant_id').selectAll('g').select('t.slug').where('g.id', '=', id);
      if (tenantId) q = q.where('g.tenant_id', '=', tenantId);
      return q.executeTakeFirst();
    });
    if (!r) throw new AppError('NOT_FOUND', 'Support access grant not found');
    return r as unknown as GrantRow;
  }

  // ---- operator side (platform API) ----

  async request(operator: PlatformOperator, tenantId: string, reason: string): Promise<SupportGrant> {
    const t = await this.platform.platformTx((trx) => trx.selectFrom('tenant').select(['id', 'slug', 'status']).where('id', '=', tenantId).executeTakeFirst());
    if (!t) throw new AppError('NOT_FOUND', 'Tenant not found');
    if (t.status !== 'active' && t.status !== 'suspended') throw new AppError('INVALID_TRANSITION', `Tenant is ${t.status}`);
    const id = newId();
    await this.platform.platformTx(async (trx) => {
      await trx
        .insertInto('support_access_grant')
        .values({ id, tenant_id: tenantId, requested_by: operator.subject, requested_by_name: operator.name, reason })
        .execute();
      await this.platformAudit.record(trx, { action: 'support_access.requested', tenantId, targetType: 'support_access', targetId: id, details: { reason } });
    });
    await this.tenantAudit(tenantId, 'support_access.requested', id, { reason, operator: operator.name, operatorSubject: operator.subject });
    return this.toDto(await this.get(id));
  }

  async listAll(status?: string): Promise<SupportGrant[]> {
    const rows = await this.platform.platformTx((trx) => {
      let q = trx.selectFrom('support_access_grant as g').innerJoin('tenant as t', 't.id', 'g.tenant_id').selectAll('g').select('t.slug').orderBy('g.requested_at', 'desc').limit(200);
      if (status && status !== 'expired') q = q.where('g.status', '=', status);
      return q.execute();
    });
    const out = (rows as unknown as GrantRow[]).map((r) => this.toDto(r));
    return status === 'expired' ? out.filter((g) => g.status === 'expired') : out;
  }

  async listForTenant(tenantId: string): Promise<SupportGrant[]> {
    const rows = await this.platform.platformTx((trx) =>
      trx.selectFrom('support_access_grant as g').innerJoin('tenant as t', 't.id', 'g.tenant_id').selectAll('g').select('t.slug').where('g.tenant_id', '=', tenantId).orderBy('g.requested_at', 'desc').limit(100).execute(),
    );
    return (rows as unknown as GrantRow[]).map((r) => this.toDto(r));
  }

  /** The operator ends their own session (platform API) or an admin revokes it (tenant API): same effect. */
  async revoke(grantId: string, by: { tenantId?: string; actor: string }): Promise<SupportGrant> {
    const g = await this.get(grantId, by.tenantId);
    if (g.status !== 'approved' && g.status !== 'requested') throw new AppError('INVALID_TRANSITION', `Grant is ${g.status}`);
    await this.platform.platformTx(async (trx) => {
      await trx.updateTable('support_access_grant').set({ status: 'revoked', revoked_at: sql<Date>`now()` }).where('id', '=', grantId).execute();
      await this.platformAudit.record(trx, { action: 'support_access.revoked', tenantId: g.tenant_id, targetType: 'support_access', targetId: grantId, details: { by: by.actor } });
    });
    await this.tenantAudit(g.tenant_id, 'support_access.revoked', grantId, { by: by.actor });
    return this.toDto(await this.get(grantId));
  }

  // ---- tenant admin side ----

  async approve(tenantId: string, grantId: string, durationMinutes: number): Promise<SupportGrant> {
    const g = await this.get(grantId, tenantId);
    if (g.status !== 'requested') throw new AppError('INVALID_TRANSITION', `Grant is ${g.status}`);
    const p = this.ctx.requirePrincipal();
    const expiresAt = new Date(Date.now() + durationMinutes * 60_000);
    await this.platform.platformTx(async (trx) => {
      await trx
        .updateTable('support_access_grant')
        .set({ status: 'approved', decided_by: p.userId, decided_by_name: p.displayName, decided_at: sql<Date>`now()`, starts_at: sql<Date>`now()`, expires_at: expiresAt })
        .where('id', '=', grantId)
        .execute();
      await this.platformAudit.record(trx, {
        actorType: 'system',
        actorId: p.userId,
        action: 'support_access.approved',
        tenantId,
        targetType: 'support_access',
        targetId: grantId,
        details: { approvedBy: p.displayName, durationMinutes, expiresAt: expiresAt.toISOString() },
      });
    });
    await this.tenantAudit(tenantId, 'support_access.approved', grantId, { durationMinutes, expiresAt: expiresAt.toISOString(), operator: g.requested_by_name }, { type: 'user', id: p.userId });
    return this.toDto(await this.get(grantId));
  }

  async deny(tenantId: string, grantId: string): Promise<SupportGrant> {
    const g = await this.get(grantId, tenantId);
    if (g.status !== 'requested') throw new AppError('INVALID_TRANSITION', `Grant is ${g.status}`);
    const p = this.ctx.requirePrincipal();
    await this.platform.platformTx(async (trx) => {
      await trx
        .updateTable('support_access_grant')
        .set({ status: 'denied', decided_by: p.userId, decided_by_name: p.displayName, decided_at: sql<Date>`now()` })
        .where('id', '=', grantId)
        .execute();
      await this.platformAudit.record(trx, { actorType: 'system', actorId: p.userId, action: 'support_access.denied', tenantId, targetType: 'support_access', targetId: grantId, details: { deniedBy: p.displayName } });
    });
    await this.tenantAudit(tenantId, 'support_access.denied', grantId, { operator: g.requested_by_name }, { type: 'user', id: p.userId });
    return this.toDto(await this.get(grantId));
  }

  // ---- the session itself (AuthService, tenant host) ----

  /** The active grant of this operator on this tenant, if any. */
  async activeGrant(tenantId: string, operatorSubject: string): Promise<GrantRow | null> {
    const r = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('support_access_grant')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('requested_by', '=', operatorSubject)
        .where('status', '=', 'approved')
        .where('starts_at', '<=', sql<Date>`now()`)
        .where('expires_at', '>', sql<Date>`now()`)
        .orderBy('expires_at', 'desc')
        .executeTakeFirst(),
    );
    return (r as unknown as GrantRow | undefined) ?? null;
  }

  /**
   * The tenant user standing for the operator during the grant (created on first use, deactivated users stay so).
   * `issuer` is the platform realm issuer; the first request of an hour is written to both audit logs.
   */
  async session(tenantId: string, operator: PlatformOperator, issuer: string): Promise<SupportSession | null> {
    const grant = await this.activeGrant(tenantId, operator.subject);
    if (!grant) return null;
    const displayName = `Support: ${operator.name}`;
    const userId = await this.database.db.tx({ tenantId }, async (trx) => {
      const row = await trx
        .insertInto('user')
        .values({ tenant_id: tenantId, id: newId(), oidc_issuer: issuer, oidc_subject: operator.subject, email: operator.email, display_name: displayName, last_login_at: new Date() })
        .onConflict((oc) => oc.columns(['tenant_id', 'oidc_subject']).doUpdateSet({ display_name: displayName, last_login_at: new Date() }))
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    const key = `${grant.id}`;
    if ((this.#sessions.get(key) ?? 0) < Date.now() - 3_600_000) {
      this.#sessions.set(key, Date.now());
      await this.tenantAudit(tenantId, 'support_access.session_started', grant.id, { operator: operator.name, expiresAt: grant.expires_at?.toISOString() }, { type: 'user', id: userId });
      await this.platformAudit.record(undefined, { actorType: 'platform_operator', actorId: operator.subject, action: 'support_access.session_started', tenantId, targetType: 'support_access', targetId: grant.id, details: { operator: operator.name } });
    }
    return { grantId: grant.id, userId, displayName, expiresAt: grant.expires_at! };
  }

  private async tenantAudit(tenantId: string, action: string, grantId: string, details: Record<string, unknown>, actor?: { type: 'user' | 'system'; id: string | null }): Promise<void> {
    try {
      await this.database.db.tx({ tenantId }, (trx) =>
        this.audit.record(trx, { action, resourceType: 'support_access', resourceId: grantId, actor: actor ?? { type: 'platform_operator', id: null }, details }),
      );
    } catch (e) {
      this.#log.error(`tenant audit ${action} failed: ${(e as Error).message}`);
      throw e;
    }
  }
}
