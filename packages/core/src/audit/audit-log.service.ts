import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { decodeCursor, encodeCursor, type AuditEvent, type AuditQuery, type AuditVerify, type CursorPage } from '@dms/contracts';
import { sql } from '@dms/db';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { AuditSealService } from './audit-seal.service.js';
import { AuditService } from './audit.service.js';

const Cursor = z.object({ t: z.string(), id: z.uuid() });

/**
 * Audit log reads (T2.07): `GET /audit` (filters, newest first, keyset cursor) and `GET /audit/verify`, both
 * behind the `audit.read` permission. Each query is itself audited (`audit.queried`).
 */
@Injectable()
export class AuditLogService {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly seals: AuditSealService,
  ) {}

  async list(q: AuditQuery): Promise<CursorPage<AuditEvent>> {
    await this.authz.requirePermission('audit.read', { type: 'audit' });
    return this.db.tx(async (trx) => {
      let query = trx
        .selectFrom('audit_event as e')
        .leftJoin('audit_seal as s', (j) => j.onRef('s.audit_id', '=', 'e.id').onRef('s.tenant_id', '=', 'e.tenant_id'))
        .select([
          'e.id',
          'e.occurred_at',
          'e.action',
          'e.actor_type',
          'e.actor_id',
          'e.on_behalf_of',
          'e.resource_type',
          'e.resource_id',
          'e.document_id',
          'e.version_no',
          'e.outcome',
          'e.request_id',
          sql<string | null>`host(e.ip)`.as('ip'),
          'e.user_agent',
          'e.details',
          's.seq',
        ])
        .orderBy('e.occurred_at', 'desc')
        .orderBy('e.id', 'desc')
        .limit(q.limit + 1);
      if (q.actorId) query = query.where('e.actor_id', '=', q.actorId);
      if (q.action) query = q.action.endsWith('.') ? query.where('e.action', 'like', `${q.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : query.where('e.action', '=', q.action);
      if (q.resourceType) query = query.where('e.resource_type', '=', q.resourceType);
      if (q.resourceId) query = query.where('e.resource_id', '=', q.resourceId);
      if (q.documentId) query = query.where('e.document_id', '=', q.documentId);
      if (q.outcome) query = query.where('e.outcome', '=', q.outcome);
      if (q.from) query = query.where('e.occurred_at', '>=', new Date(q.from));
      if (q.to) query = query.where('e.occurred_at', '<', new Date(q.to));
      if (q.cursor) {
        const c = decodeCursor(q.cursor, Cursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        query = query.where((eb) => eb(eb.tuple(eb.ref('e.occurred_at'), eb.ref('e.id')), '<', eb.tuple(eb.val(new Date(c.t)), eb.val(c.id))));
      }
      const rows = await query.execute();
      const page = rows.slice(0, q.limit);
      const names = await this.users.summaries(trx, page.filter((r) => r.actor_type === 'user').map((r) => r.actor_id));
      const { cursor: _c, limit: _l, ...filters } = q;
      await this.audit.record(trx, { action: 'audit.queried', resourceType: 'audit', details: { filters, returned: page.length } });
      const last = page.at(-1);
      return {
        items: page.map((r) => ({
          id: r.id,
          occurredAt: r.occurred_at.toISOString(),
          action: r.action,
          actor: { type: r.actor_type as AuditEvent['actor']['type'], id: r.actor_id, displayName: r.actor_id ? (names.get(r.actor_id)?.displayName ?? null) : null },
          onBehalfOf: r.on_behalf_of,
          resourceType: r.resource_type,
          resourceId: r.resource_id,
          documentId: r.document_id,
          versionNo: r.version_no,
          outcome: r.outcome as AuditEvent['outcome'],
          requestId: r.request_id,
          ip: r.ip,
          userAgent: r.user_agent,
          details: r.details && typeof r.details === 'object' && !Array.isArray(r.details) ? (r.details as Record<string, unknown>) : {},
          sealSeq: r.seq === null ? null : Number(r.seq),
        })),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.occurred_at.toISOString(), id: last.id }) : null,
      };
    });
  }

  async verify(): Promise<AuditVerify> {
    await this.authz.requirePermission('audit.read', { type: 'audit' });
    return this.db.tx(async (trx) => {
      const r = await this.seals.verify(trx);
      await this.audit.record(trx, { action: 'audit.verified', resourceType: 'audit', details: { ok: r.ok, sealed: r.sealed, headSeq: r.headSeq, mismatch: r.mismatch } });
      return r;
    });
  }
}
