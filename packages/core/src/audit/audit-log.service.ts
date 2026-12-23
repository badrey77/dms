import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  AUDIT_EXPORT_ROW_CAP,
  decodeCursor,
  encodeCursor,
  newId,
  type AuditEvent,
  type AuditExport,
  type AuditExportQuery,
  type AuditQuery,
  type AuditVerify,
  type CursorPage,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { defineQueue, type JobQueue } from '@dms/queue';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { AuditSealService } from './audit-seal.service.js';
import { AuditService } from './audit.service.js';

const Cursor = z.object({ t: z.string(), id: z.uuid() });

/** Per tenant: builds the CSV of an audit export (T15.03). */
export const AUDIT_EXPORT = defineQueue<{ exportId: string }>('audit.export', { retryLimit: 1, expireInSeconds: 1800 });

/**
 * One page of the audit log for a filter, newest first (keyset on occurred_at, id): shared by `GET /audit` and the CSV export.
 * The filters are served by `audit_event_time_idx`, `audit_event_actor_time_idx`, `audit_event_action_idx` and
 * `audit_event_resource_idx` (all tenant-leading; see the EXPLAIN test in phase15.int.test.ts).
 */
export async function fetchAuditPage(trx: Tx, users: UsersService, q: AuditExportQuery & { limit: number; cursor?: string | undefined }): Promise<CursorPage<AuditEvent>> {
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
  const names = await users.summaries(trx, page.filter((r) => r.actor_type === 'user').map((r) => r.actor_id));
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
}

const CSV_COLUMNS = ['id', 'occurredAt', 'action', 'actorType', 'actorId', 'actorName', 'onBehalfOf', 'resourceType', 'resourceId', 'documentId', 'versionNo', 'outcome', 'requestId', 'ip', 'userAgent', 'sealSeq', 'details'] as const;

/** One CSV field: quoted when needed; a leading `= + - @` is neutralised (spreadsheet formula injection). */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(e: AuditEvent): string {
  const cells: Record<(typeof CSV_COLUMNS)[number], unknown> = {
    id: e.id,
    occurredAt: e.occurredAt,
    action: e.action,
    actorType: e.actor.type,
    actorId: e.actor.id,
    actorName: e.actor.displayName,
    onBehalfOf: e.onBehalfOf,
    resourceType: e.resourceType,
    resourceId: e.resourceId,
    documentId: e.documentId,
    versionNo: e.versionNo,
    outcome: e.outcome,
    requestId: e.requestId,
    ip: e.ip,
    userAgent: e.userAgent,
    sealSeq: e.sealSeq,
    details: e.details,
  };
  return CSV_COLUMNS.map((c) => csvField(cells[c])).join(',');
}

/**
 * Audit log reads (T2.07, T15.03): `GET /audit` (filters, newest first, keyset cursor), `GET /audit/verify`, and the CSV export
 * jobs, behind `audit.read` (reads) and `audit.export` (export). Each query, verification and export is itself audited.
 */
@Injectable()
export class AuditLogService {
  readonly #log = new Logger('AuditExport');

  constructor(
    private readonly db: TenantDb,
    private readonly database: DatabaseService,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly seals: AuditSealService,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue | undefined,
  ) {}

  async list(q: AuditQuery): Promise<CursorPage<AuditEvent>> {
    await this.authz.requirePermission('audit.read', { type: 'audit' });
    return this.db.tx(async (trx) => {
      const page = await fetchAuditPage(trx, this.users, q);
      const { cursor: _c, limit: _l, ...filters } = q;
      await this.audit.record(trx, { action: 'audit.queried', resourceType: 'audit', details: { filters, returned: page.items.length } });
      return page;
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

  // ---- export ----

  /** `GET /audit/export`: queue a CSV build for the filter (`audit.export`); 202 with the job. */
  async requestExport(filters: AuditExportQuery): Promise<AuditExport> {
    const principal = await this.authz.requirePermission('audit.export', { type: 'audit' });
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      const id = newId();
      await sql`insert into audit_export (tenant_id, id, filters, requested_by) values (app_current_tenant(), ${id}::uuid, ${JSON.stringify(filters)}::jsonb, ${principal.userId}::uuid)`.execute(trx);
      await this.audit.record(trx, { action: 'audit.export_requested', resourceType: 'audit_export', resourceId: id, details: { filters } });
      await this.queue!.createQueue(AUDIT_EXPORT);
      await this.queue!.send(AUDIT_EXPORT, { exportId: id }, { tenantId, userId: principal.userId, tx: trx, singletonKey: `audit-export:${id}` });
      return (await this.loadExport(trx, id))!;
    });
  }

  async exportStatus(id: string): Promise<AuditExport> {
    await this.authz.requirePermission('audit.export', { type: 'audit' });
    return this.db.read(async (trx) => {
      const e = await this.loadExport(trx, id);
      if (!e) throw new AppError('NOT_FOUND', 'Export not found');
      return e;
    });
  }

  async exportDownload(id: string): Promise<{ csv: Buffer; rowCount: number }> {
    await this.authz.requirePermission('audit.export', { type: 'audit' });
    return this.db.tx(async (trx) => {
      const r = (await sql<{ status: string; content: Buffer | null; row_count: number | null; expires_at: Date }>`select status, content, row_count, expires_at from audit_export where id = ${id}::uuid`.execute(trx)).rows[0];
      if (!r) throw new AppError('NOT_FOUND', 'Export not found');
      if (r.status !== 'done' || !r.content) throw new AppError('CONFLICT', `The export is not ready (status ${r.status})`, { exportStatus: r.status });
      await this.audit.record(trx, { action: 'audit.export_downloaded', resourceType: 'audit_export', resourceId: id, details: { rowCount: r.row_count } });
      return { csv: r.content, rowCount: r.row_count ?? 0 };
    });
  }

  /** The `audit.export` job: builds the CSV page by page (at most {@link AUDIT_EXPORT_ROW_CAP} rows). */
  async runExport(tenantId: string, exportId: string): Promise<void> {
    const run = <T>(fn: (trx: Tx) => Promise<T>) => this.database.db.tx({ tenantId }, fn);
    const filters = await run(async (trx) => {
      const r = (await sql<{ filters: AuditExportQuery; status: string }>`select filters, status from audit_export where id = ${exportId}::uuid for update`.execute(trx)).rows[0];
      if (!r || r.status === 'done') return null;
      await sql`update audit_export set status = 'running' where id = ${exportId}::uuid`.execute(trx);
      return r.filters;
    });
    if (!filters) return;
    try {
      const lines = [CSV_COLUMNS.join(',')];
      let cursor: string | undefined;
      let truncated = false;
      for (;;) {
        const room = AUDIT_EXPORT_ROW_CAP - (lines.length - 1);
        if (room <= 0) {
          truncated = true;
          break;
        }
        const page = await run((trx) => fetchAuditPage(trx, this.users, { ...filters, limit: Math.min(2000, room), cursor }));
        for (const e of page.items) lines.push(csvRow(e));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const content = Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
      await run((trx) => sql`update audit_export set status = 'done', content = ${content}, row_count = ${lines.length - 1}, truncated = ${truncated}, finished_at = now() where id = ${exportId}::uuid`.execute(trx));
      this.#log.log(`${tenantId}: audit export ${exportId}: ${lines.length - 1} rows${truncated ? ' (truncated)' : ''}`);
    } catch (e) {
      const message = (e as Error).message.slice(0, 500);
      await run((trx) => sql`update audit_export set status = 'failed', error = ${message}, finished_at = now() where id = ${exportId}::uuid`.execute(trx));
      throw e;
    }
  }

  /** Deletes finished exports past their expiry (daily). */
  async pruneExports(tenantId: string): Promise<number> {
    return this.database.db.tx({ tenantId }, async (trx) => Number((await sql`delete from audit_export where expires_at < now()`.execute(trx)).numAffectedRows ?? 0));
  }

  private async loadExport(trx: Tx, id: string): Promise<AuditExport | null> {
    const r = (
      await sql<{ id: string; status: AuditExport['status']; row_count: number | null; truncated: boolean; error: string | null; created_at: Date; finished_at: Date | null; expires_at: Date }>`
        select id, status, row_count, truncated, error, created_at, finished_at, expires_at from audit_export where id = ${id}::uuid`.execute(trx)
    ).rows[0];
    if (!r) return null;
    return {
      id: r.id,
      status: r.status,
      rowCount: r.row_count,
      truncated: r.truncated,
      error: r.error,
      createdAt: r.created_at.toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      expiresAt: r.expires_at.toISOString(),
      statusUrl: `/api/v1/audit/exports/${r.id}`,
      downloadUrl: r.status === 'done' ? `/api/v1/audit/exports/${r.id}/download` : null,
    };
  }
}
