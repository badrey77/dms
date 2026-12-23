import { randomInt } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Env } from '@dms/config';
import {
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  newId,
  DISPOSITION_BATCH_MAX,
  type CreateDisposition,
  type DispositionBatch,
  type DispositionBatchDetail,
  type DispositionBatchPage,
  type DispositionItem,
  type DispositionItemsQuery,
  type DispositionReason,
  type DocumentDisposition,
  type ListDispositionsQuery,
  type RetentionDuePage,
  type RetentionDueQuery,
  type RetentionSweepResult,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { Rights } from '@dms/domain/rights';
import { defineQueue, type JobQueue } from '@dms/queue';
import { z } from 'zod';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { Clock } from '../platform/clock.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { DocumentAccessService } from '../repository/document-access.service.js';
import { folderDisplayPaths } from '../repository/documents.service.js';
import { DocumentLifecycleService } from '../repository/lifecycle.service.js';
import { activeHoldsOf } from '../repository/record-guards.js';
import { renderCertificate } from './disposition-certificate.js';
import { RECORDS_ADMIN_PERMISSION } from './retention.service.js';

export const DISPOSE_APPROVE_PERMISSION = 'records.dispose_approve';
/** Per tenant: executes an approved batch (`singletonKey` per batch). */
export const DISPOSITION_EXECUTE = defineQueue<{ batchId: string }>('disposition.execute', { retryLimit: 3, retryDelay: 30, expireInSeconds: 3600 });
/** Per tenant cron: the retention sweep (report only; it never destroys anything). */
export const RETENTION_SWEEP = defineQueue<Record<string, never>>('retention.sweep', { retryLimit: 1, expireInSeconds: 1800 });

const ITEMS_IN_DETAIL = 200;
const LOG_IN_DETAIL = 500;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DueCursor = z.object({ t: z.string(), id: z.uuid() });
const BatchCursor = z.object({ c: z.string(), id: z.uuid() });
const ItemCursor = z.object({ n: z.string(), id: z.uuid() });

/** SQL: the document `d` is held by an active hold (materialised item, named in the scope, or in a held folder). Same rule as `activeHoldsOf`. */
const HELD = sql<boolean>`exists (
  select 1 from legal_hold h
   where h.status = 'active'
     and (exists (select 1 from legal_hold_item hi where hi.hold_id = h.id and hi.document_id = d.id)
          or h.scope -> 'documents' ? d.id::text
          or exists (select 1 from jsonb_array_elements(coalesce(h.scope -> 'folders', '[]'::jsonb)) sf
                       join folder rf on rf.id = (sf ->> 'id')::uuid
                       join folder df on df.id = d.folder_id
                      where df.id = rf.id or (coalesce((sf ->> 'recursive')::boolean, true) and df.path <@ rf.path))))`;

interface DueRow {
  id: string;
  name: string;
  status: string;
  is_record: boolean;
  folder_id: string;
  folder_path: string | null;
  retention_start_at: Date | null;
  disposition_due_at: Date;
  schedule_id: string;
  schedule_code: string;
  schedule_name: string;
  trigger_event: string;
  action: string;
  approval_required: boolean;
  held: boolean;
  batch_id: string | null;
  batch_code: string | null;
  batch_status: string | null;
}

/** Statuses a document may be proposed from: `in_workflow`, `trashed` and the capture statuses never are. */
const DUE_SELECT = sql`
  d.id, d.name, d.status, d.is_record, d.folder_id, f.path::text as folder_path, d.retention_start_at, d.disposition_due_at,
  s.id as schedule_id, s.code as schedule_code, s.name as schedule_name, s.trigger_event, s.action, s.approval_required,
  ${HELD} as held, i.batch_id, b.code as batch_code, b.status as batch_status`;
const DUE_FROM = sql`
  from document d
  join retention_schedule s on s.id = d.retention_schedule_id
  join folder f on f.id = d.folder_id
  left join disposition_item i on i.document_id = d.id and i.open
  left join disposition_batch b on b.id = i.batch_id`;
const dueWhere = (now: Date) => sql`d.deleted_at is null and d.status in ('active', 'retained') and d.disposition_due_at <= ${now} and s.action = 'destroy'`;

interface BatchRow {
  id: string;
  code: string;
  status: DispositionBatch['status'];
  source: 'manual' | 'sweep';
  auto_approved: boolean;
  item_count: number;
  requested_by: string | null;
  requested_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  rejected_by: string | null;
  rejected_at: Date | null;
  reject_reason: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  row_version: number;
}
const BATCH_COLS = sql`id, code, status, source, auto_approved, item_count, requested_by, requested_at, approved_by, approved_at, rejected_by, rejected_at, reject_reason, started_at, finished_at, row_version`;

interface ItemRow {
  id: string;
  document_id: string;
  document_name: string;
  folder_path: string | null;
  schedule_code: string;
  action: 'destroy' | 'review' | 'transfer';
  due_at: Date;
  status: DispositionItem['status'];
  reason: DispositionReason | null;
  executed_at: Date | null;
  certificate: boolean;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export interface BatchResult {
  item: DispositionBatch;
  etag: number;
}
export interface SkippedDocument {
  documentId: string;
  name: string | null;
  reason: DispositionReason;
}

/**
 * Disposition (T15.01, T15.02, D-25): the due list, the sweep, batches with typed-confirmation approval, and the executor that
 * destroys content, keeps a metadata stub and writes a certificate of destruction.
 *
 * Decisions:
 * - Rights: listing, creating and sweeping need `records.manage`; approving and rejecting need `records.dispose_approve` (the
 *   Records manager role has both; the requester MAY approve their own batch, no four-eyes rule: the plan names none).
 * - Approval: a batch whose schedules ALL have `approvalRequired = false` is approved at creation (`autoApproved`); any schedule
 *   that requires approval makes the whole batch `pending_approval`.
 * - A document sits in at most one open batch. Documents only change status when the executor runs them
 *   (`active|retained -> disposition_pending -> disposed`); rejecting a batch touches no document.
 * - Executor: every item in its own transaction; `SELECT ... FOR UPDATE` then the holds are re-checked live ({@link activeHoldsOf}).
 *   It deliberately does not call `assertDocumentGuard('delete')`: that guard refuses records, and records ARE disposable here.
 *   Blobs are never deleted by it: dropping the version, page and rendition rows frees them for the GC after its grace period.
 */
@Injectable()
export class DispositionService {
  readonly #log = new Logger('Disposition');

  constructor(
    private readonly db: TenantDb,
    private readonly database: DatabaseService,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
    private readonly clock: Clock,
    private readonly lifecycle: DocumentLifecycleService,
    private readonly access: DocumentAccessService,
    @Inject(ENV) private readonly env: Pick<Env, 'DISPOSITION_SWEEP_CAP'>,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue | undefined,
  ) {}

  // ---- due list and sweep ----

  async due(q: RetentionDueQuery): Promise<RetentionDuePage> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_due' });
    const cursor = q.cursor ? decodeCursor(q.cursor, DueCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    return this.db.read(async (trx) => {
      const now = await this.clock.now(trx);
      const filters = [dueWhere(now)];
      if (q.scheduleId) filters.push(sql`s.id = ${q.scheduleId}::uuid`);
      const totalsWhere = sql.join(filters, sql` and `);
      if (q.q) filters.push(sql`d.name ilike ${`%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`);
      if (q.state === 'eligible') filters.push(sql`i.id is null and not ${HELD}`);
      if (q.state === 'held') filters.push(HELD);
      if (cursor) filters.push(sql`(d.disposition_due_at, d.id) > (${new Date(cursor.t)}, ${cursor.id}::uuid)`);
      const rows = (
        await sql<DueRow>`select ${DUE_SELECT} ${DUE_FROM} where ${sql.join(filters, sql` and `)} order by d.disposition_due_at, d.id limit ${q.limit + 1}`.execute(trx)
      ).rows;
      const page = rows.slice(0, q.limit);
      const holds = new Map<string, { id: string; name: string }[]>();
      for (const r of page) if (r.held) holds.set(r.id, await activeHoldsOf(trx, r.id, r.folder_id));
      const paths = await folderDisplayPaths(trx, page.flatMap((r) => (r.folder_path ? [r.folder_path] : [])));
      const t = (
        await sql<{ due: string; eligible: string; held: string; in_batch: string }>`
          select count(*) as due,
                 count(*) filter (where i.id is null and not ${HELD}) as eligible,
                 count(*) filter (where ${HELD}) as held,
                 count(*) filter (where i.id is not null) as in_batch
            ${DUE_FROM} where ${totalsWhere}`.execute(trx)
      ).rows[0]!;
      const last = page.at(-1);
      return {
        items: page.map((r) => {
          const hs = holds.get(r.id) ?? [];
          return {
            documentId: r.id,
            name: r.name,
            folderPath: r.folder_path ? (paths.get(r.folder_path) ?? null) : null,
            status: r.status as 'active',
            scheduleId: r.schedule_id,
            scheduleCode: r.schedule_code,
            scheduleName: r.schedule_name,
            trigger: r.trigger_event as 'created',
            action: r.action as 'destroy',
            approvalRequired: r.approval_required,
            startAt: iso(r.retention_start_at),
            dueAt: r.disposition_due_at.toISOString(),
            isRecord: r.is_record,
            held: r.held,
            holds: hs,
            excluded: r.held ? { code: 'LEGAL_HOLD_ACTIVE' as const, holds: hs } : null,
            batch: r.batch_id ? { id: r.batch_id, code: r.batch_code!, status: r.batch_status as 'approved' } : null,
          };
        }),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.disposition_due_at.toISOString(), id: last.id }) : null,
        now: now.toISOString(),
        totals: { due: Number(t.due), eligible: Number(t.eligible), held: Number(t.held), inBatch: Number(t.in_batch) },
      };
    });
  }

  /** `POST /retention/sweep`: examine the due set (at most the per-run cap), report held and batched documents, optionally propose a batch. */
  async sweep(input: { dryRun: boolean; createBatch: boolean }): Promise<RetentionSweepResult> {
    const principal = await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_due' });
    return this.db.tx((trx) => this.runSweep(trx, input, { type: 'user', id: principal.userId }));
  }

  /** The daily job: report and audit, no batch (a person proposes). */
  sweepTenant(tenantId: string): Promise<RetentionSweepResult> {
    return this.database.db.tx({ tenantId }, (trx) => this.runSweep(trx, { dryRun: false, createBatch: false }, { type: 'system', id: null }));
  }

  private async runSweep(trx: Tx, input: { dryRun: boolean; createBatch: boolean }, actor: AuditActor): Promise<RetentionSweepResult> {
    const now = await this.clock.now(trx);
    const cap = this.env.DISPOSITION_SWEEP_CAP;
    const rows = (await sql<DueRow>`select ${DUE_SELECT} ${DUE_FROM} where ${dueWhere(now)} order by d.disposition_due_at, d.id limit ${cap + 1}`.execute(trx)).rows;
    const capped = rows.length > cap;
    const scanned = rows.slice(0, cap);
    const eligible = scanned.filter((r) => !r.held && !r.batch_id);
    const held = scanned.filter((r) => r.held);
    const batched = scanned.filter((r) => r.batch_id && !r.held);
    const excluded: RetentionSweepResult['excluded'] = [];
    for (const r of [...held, ...batched].slice(0, 100)) {
      if (r.held) excluded.push({ documentId: r.id, name: r.name, reason: { code: 'LEGAL_HOLD_ACTIVE', holds: await activeHoldsOf(trx, r.id, r.folder_id) } });
      else excluded.push({ documentId: r.id, name: r.name, reason: { code: 'IN_BATCH', batch: { id: r.batch_id!, code: r.batch_code! } } });
    }
    let batchId: string | null = null;
    let batchCode: string | null = null;
    if (!input.dryRun && input.createBatch && eligible.length) {
      const made = await this.insertBatch(trx, eligible.slice(0, DISPOSITION_BATCH_MAX), 'sweep', actor);
      batchId = made.id;
      batchCode = made.code;
    }
    if (!input.dryRun) {
      await this.audit.record(trx, {
        action: 'retention.swept',
        resourceType: 'retention_due',
        actor,
        details: { scanned: scanned.length, eligible: eligible.length, held: held.length, alreadyBatched: batched.length, capped, batchId },
      });
    }
    return { dryRun: input.dryRun, now: now.toISOString(), cap, scanned: scanned.length, eligible: eligible.length, held: held.length, alreadyBatched: batched.length, capped, excluded, batchId, batchCode };
  }

  // ---- batches ----

  async create(input: CreateDisposition): Promise<BatchResult & { skipped: SkippedDocument[] }> {
    const principal = await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'disposition_batch' });
    const actor: AuditActor = { type: 'user', id: principal.userId };
    return this.db.tx(async (trx) => {
      const now = await this.clock.now(trx);
      const skipped: SkippedDocument[] = [];
      let picked: DueRow[];
      if (input.all) {
        const extra = input.scheduleId ? sql` and s.id = ${input.scheduleId}::uuid` : sql``;
        picked = (
          await sql<DueRow>`select ${DUE_SELECT} ${DUE_FROM} where ${dueWhere(now)} and i.id is null and not ${HELD}${extra}
                             order by d.disposition_due_at, d.id limit ${DISPOSITION_BATCH_MAX}`.execute(trx)
        ).rows;
      } else {
        const ids = [...new Set(input.documentIds ?? [])];
        const known = await trx.selectFrom('document').select(['id', 'name']).where('id', 'in', ids).execute();
        const unknown = ids.filter((id) => !known.some((k) => k.id === id));
        if (unknown.length) {
          throw new AppError('VALIDATION_FAILED', 'Unknown documents', { errors: unknown.map((id) => ({ path: 'documentIds', code: 'UNKNOWN_DOCUMENT', message: `Document ${id} does not exist`, value: id })) });
        }
        const dueRows = (await sql<DueRow>`select ${DUE_SELECT} ${DUE_FROM} where d.id = any(${sql.val(ids)}::uuid[]) and d.deleted_at is null`.execute(trx)).rows;
        picked = [];
        for (const k of known) {
          const r = dueRows.find((x) => x.id === k.id);
          const reason = await this.exclusion(trx, k.id, r, now);
          if (reason) skipped.push({ documentId: k.id, name: k.name, reason });
          else picked.push(r!);
        }
      }
      if (!picked.length) throw new AppError('RECORD_RULE_FAILED', 'No eligible due document: nothing to propose', { skipped });
      const made = await this.insertBatch(trx, picked, 'manual', actor);
      const dto = (await this.batchDtos(trx, [made.id]))[0]!;
      return { item: dto.item, etag: dto.etag, skipped };
    });
  }

  /** Why a requested document cannot be proposed, or null. */
  private async exclusion(trx: Tx, documentId: string, r: DueRow | undefined, now: Date): Promise<DispositionReason | null> {
    const d = await trx.selectFrom('document').select(['status', 'deleted_at', 'folder_id', 'disposition_due_at', 'retention_schedule_id']).where('id', '=', documentId).executeTakeFirstOrThrow();
    if (d.deleted_at) return { code: 'DOCUMENT_GONE' };
    if (!['active', 'retained'].includes(d.status)) return { code: 'NOT_ELIGIBLE', status: d.status };
    if (!d.retention_schedule_id || !d.disposition_due_at || d.disposition_due_at > now || !r) return { code: 'NOT_DUE' };
    if (r.action !== 'destroy') return { code: 'ACTION_NOT_SUPPORTED' };
    const holds = await activeHoldsOf(trx, documentId, d.folder_id);
    if (holds.length) return { code: 'LEGAL_HOLD_ACTIVE', holds };
    if (r.batch_id) return { code: 'IN_BATCH', batch: { id: r.batch_id, code: r.batch_code! } };
    return null;
  }

  private async insertBatch(trx: Tx, docs: DueRow[], source: 'manual' | 'sweep', actor: AuditActor): Promise<{ id: string; code: string; autoApproved: boolean }> {
    const id = newId();
    const autoApproved = docs.every((d) => !d.approval_required);
    let code = '';
    for (let attempt = 0; ; attempt++) {
      code = `DB-${Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')}`;
      const clash = await sql`select 1 from disposition_batch where code = ${code}`.execute(trx);
      if (!clash.rows.length) break;
      if (attempt > 8) throw new AppError('CONFLICT', 'Could not allocate a batch code');
    }
    const now = await this.clock.now(trx);
    await sql`
      insert into disposition_batch (tenant_id, id, code, status, source, auto_approved, item_count, requested_by, requested_at, approved_at)
      values (app_current_tenant(), ${id}::uuid, ${code}, ${autoApproved ? 'approved' : 'pending_approval'}, ${source}, ${autoApproved}, ${docs.length}, ${actor.id}::uuid, ${now}, ${autoApproved ? now : null})`.execute(trx);
    const paths = await folderDisplayPaths(trx, docs.flatMap((d) => (d.folder_path ? [d.folder_path] : [])));
    try {
      for (const d of docs) {
        await sql`
          insert into disposition_item (tenant_id, id, batch_id, document_id, document_name, folder_path, schedule_id, schedule_code, action, due_at)
          values (app_current_tenant(), ${newId()}::uuid, ${id}::uuid, ${d.id}::uuid, ${d.name}, ${d.folder_path ? (paths.get(d.folder_path) ?? null) : null}, ${d.schedule_id}::uuid, ${d.schedule_code}, ${d.action}, ${d.disposition_due_at})`.execute(trx);
      }
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError('CONFLICT', 'A document is already in another open batch');
      throw e;
    }
    await this.logEvent(trx, id, actor.id, 'created', null, { source, itemCount: docs.length, code });
    await this.audit.record(trx, { action: 'disposition_batch.created', resourceType: 'disposition_batch', resourceId: id, actor, details: { code, source, itemCount: docs.length, autoApproved } });
    if (autoApproved) {
      await this.logEvent(trx, id, null, 'auto_approved', null, { reason: 'no schedule in the batch requires approval' });
      await this.audit.record(trx, { action: 'disposition_batch.approved', resourceType: 'disposition_batch', resourceId: id, actor, details: { code, auto: true } });
      await this.enqueueExecute(trx, id, actor.id);
    }
    return { id, code, autoApproved };
  }

  async list(q: ListDispositionsQuery): Promise<DispositionBatchPage> {
    await this.authz.requireAnyPermission([RECORDS_ADMIN_PERMISSION, DISPOSE_APPROVE_PERMISSION]);
    const cursor = q.cursor ? decodeCursor(q.cursor, BatchCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    return this.db.read(async (trx) => {
      const filters = [sql`true`];
      if (q.status) filters.push(sql`status = ${q.status}`);
      if (cursor) filters.push(sql`(created_at, id) < (${new Date(cursor.c)}, ${cursor.id}::uuid)`);
      const rows = (await sql<{ id: string; created_at: Date }>`select id, created_at from disposition_batch where ${sql.join(filters, sql` and `)} order by created_at desc, id desc limit ${q.limit + 1}`.execute(trx)).rows;
      const page = rows.slice(0, q.limit);
      const dtos = await this.batchDtos(trx, page.map((r) => r.id));
      const last = page.at(-1);
      return { items: dtos.map((d) => d.item), nextCursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_at.toISOString(), id: last.id }) : null };
    });
  }

  async get(id: string): Promise<{ item: DispositionBatchDetail; etag: number }> {
    await this.authz.requireAnyPermission([RECORDS_ADMIN_PERMISSION, DISPOSE_APPROVE_PERMISSION]);
    return this.db.read(async (trx) => {
      const [b] = await this.batchDtos(trx, [id]);
      if (!b) throw new AppError('NOT_FOUND', 'Disposition batch not found');
      const items = await this.itemsPage(trx, id, { limit: ITEMS_IN_DETAIL });
      const log = (
        await sql<{ id: string; at: Date; actor_id: string | null; kind: string; document_id: string | null; details: Record<string, unknown> }>`
          select id, at, actor_id, kind, document_id, details from disposition_event where batch_id = ${id}::uuid order by at, id limit ${LOG_IN_DETAIL}`.execute(trx)
      ).rows;
      const users = await this.users.summaries(trx, log.map((l) => l.actor_id));
      return {
        etag: b.etag,
        item: {
          ...b.item,
          items: items.items,
          itemsNextCursor: items.nextCursor,
          log: log.map((l) => ({ id: l.id, at: l.at.toISOString(), actor: l.actor_id ? (users.get(l.actor_id) ?? null) : null, kind: l.kind, documentId: l.document_id, details: l.details ?? {} })),
        },
      };
    });
  }

  async items(id: string, q: DispositionItemsQuery): Promise<{ items: DispositionItem[]; nextCursor: string | null }> {
    await this.authz.requireAnyPermission([RECORDS_ADMIN_PERMISSION, DISPOSE_APPROVE_PERMISSION]);
    return this.db.read(async (trx) => {
      if (!(await sql`select 1 from disposition_batch where id = ${id}::uuid`.execute(trx)).rows.length) throw new AppError('NOT_FOUND', 'Disposition batch not found');
      return this.itemsPage(trx, id, q);
    });
  }

  private async itemsPage(trx: Tx, batchId: string, q: { limit: number; cursor?: string | undefined; status?: string | undefined }): Promise<{ items: DispositionItem[]; nextCursor: string | null }> {
    const cursor = q.cursor ? decodeCursor(q.cursor, ItemCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    const filters = [sql`i.batch_id = ${batchId}::uuid`];
    if (q.status) filters.push(sql`i.status = ${q.status}`);
    if (cursor) filters.push(sql`(i.document_name, i.id) > (${cursor.n}, ${cursor.id}::uuid)`);
    const rows = (
      await sql<ItemRow>`
        select i.id, i.document_id, i.document_name, i.folder_path, i.schedule_code, i.action, i.due_at, i.status, i.reason, i.executed_at,
               exists (select 1 from document_disposition x where x.document_id = i.document_id and x.batch_id = i.batch_id) as certificate
          from disposition_item i where ${sql.join(filters, sql` and `)} order by i.document_name, i.id limit ${q.limit + 1}`.execute(trx)
    ).rows;
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.id,
        documentId: r.document_id,
        name: r.document_name,
        folderPath: r.folder_path,
        scheduleCode: r.schedule_code,
        action: r.action,
        dueAt: r.due_at.toISOString(),
        status: r.status,
        reason: r.reason,
        executedAt: iso(r.executed_at),
        certificate: r.certificate,
      })),
      nextCursor: rows.length > q.limit && last ? encodeCursor({ n: last.document_name, id: last.id }) : null,
    };
  }

  /** Batch rows to DTOs (counts, users) in the order of `ids`. */
  private async batchDtos(trx: Tx, ids: string[]): Promise<BatchResult[]> {
    if (!ids.length) return [];
    const rows = (await sql<BatchRow>`select ${BATCH_COLS} from disposition_batch where id = any(${sql.val(ids)}::uuid[])`.execute(trx)).rows;
    const counts = (
      await sql<{ batch_id: string; status: string; n: string }>`select batch_id, status, count(*) as n from disposition_item where batch_id = any(${sql.val(ids)}::uuid[]) group by 1, 2`.execute(trx)
    ).rows;
    const users = await this.users.summaries(trx, rows.flatMap((r) => [r.requested_by, r.approved_by, r.rejected_by]));
    const out: BatchResult[] = [];
    for (const id of ids) {
      const r = rows.find((x) => x.id === id);
      if (!r) continue;
      const c = { pending: 0, done: 0, skipped: 0, failed: 0 };
      for (const k of counts) if (k.batch_id === id) c[k.status as keyof typeof c] = Number(k.n);
      out.push({
        etag: r.row_version,
        item: {
          id: r.id,
          code: r.code,
          status: r.status,
          source: r.source,
          autoApproved: r.auto_approved,
          itemCount: r.item_count,
          counts: c,
          requestedBy: r.requested_by ? (users.get(r.requested_by) ?? null) : null,
          requestedAt: r.requested_at.toISOString(),
          approvedBy: r.approved_by ? (users.get(r.approved_by) ?? null) : null,
          approvedAt: iso(r.approved_at),
          rejectedBy: r.rejected_by ? (users.get(r.rejected_by) ?? null) : null,
          rejectedAt: iso(r.rejected_at),
          rejectReason: r.reject_reason,
          startedAt: iso(r.started_at),
          finishedAt: iso(r.finished_at),
          rowVersion: r.row_version,
        },
      });
    }
    return out;
  }

  /** `POST /dispositions/{id}/approve`: the approver types the batch id or code. */
  async approve(id: string, ifMatch: string | undefined, confirm: string): Promise<BatchResult> {
    const principal = await this.authz.requirePermission(DISPOSE_APPROVE_PERMISSION, { type: 'disposition_batch', id });
    const actor: AuditActor = { type: 'user', id: principal.userId };
    return this.db.tx(async (trx) => {
      const b = await this.lock(trx, id);
      if (ifMatch !== undefined && !ifMatchSatisfied(ifMatch, b.row_version)) throw new AppError('VERSION_CONFLICT', 'The batch changed since you loaded it', { currentRowVersion: b.row_version });
      if (b.status !== 'pending_approval') throw new AppError('INVALID_TRANSITION', `Only a pending batch can be approved (status ${b.status})`, { from: b.status, to: 'approved' });
      const typed = confirm.trim().toLowerCase();
      if (typed !== b.id.toLowerCase() && typed !== b.code.toLowerCase()) throw new AppError('CONFIRMATION_MISMATCH', 'Type the batch id or its code to approve', { expected: 'batch id or code' });
      const now = await this.clock.now(trx);
      await sql`update disposition_batch set status = 'approved', approved_by = ${principal.userId}::uuid, approved_at = ${now}, row_version = row_version + 1 where id = ${id}::uuid`.execute(trx);
      await this.logEvent(trx, id, principal.userId, 'approved', null, { code: b.code });
      await this.audit.record(trx, { action: 'disposition_batch.approved', resourceType: 'disposition_batch', resourceId: id, actor, details: { code: b.code, itemCount: b.item_count } });
      await this.enqueueExecute(trx, id, principal.userId);
      return (await this.batchDtos(trx, [id]))[0]!;
    });
  }

  async reject(id: string, ifMatch: string | undefined, reason: string): Promise<BatchResult> {
    const principal = await this.authz.requirePermission(DISPOSE_APPROVE_PERMISSION, { type: 'disposition_batch', id });
    const actor: AuditActor = { type: 'user', id: principal.userId };
    return this.db.tx(async (trx) => {
      const b = await this.lock(trx, id);
      if (ifMatch !== undefined && !ifMatchSatisfied(ifMatch, b.row_version)) throw new AppError('VERSION_CONFLICT', 'The batch changed since you loaded it', { currentRowVersion: b.row_version });
      if (b.status !== 'pending_approval') throw new AppError('INVALID_TRANSITION', `Only a pending batch can be rejected (status ${b.status})`, { from: b.status, to: 'rejected' });
      const now = await this.clock.now(trx);
      await sql`update disposition_batch set status = 'rejected', rejected_by = ${principal.userId}::uuid, rejected_at = ${now}, reject_reason = ${reason}, finished_at = ${now}, row_version = row_version + 1 where id = ${id}::uuid`.execute(trx);
      // The documents are untouched; they return to the due list.
      await sql`update disposition_item set open = false where batch_id = ${id}::uuid`.execute(trx);
      await this.logEvent(trx, id, principal.userId, 'rejected', null, { reason });
      await this.audit.record(trx, { action: 'disposition_batch.rejected', resourceType: 'disposition_batch', resourceId: id, actor, details: { code: b.code, reason } });
      return (await this.batchDtos(trx, [id]))[0]!;
    });
  }

  private async lock(trx: Tx, id: string): Promise<BatchRow> {
    const row = (await sql<BatchRow>`select ${BATCH_COLS} from disposition_batch where id = ${id}::uuid for update`.execute(trx)).rows[0];
    if (!row) throw new AppError('NOT_FOUND', 'Disposition batch not found');
    return row;
  }

  private async logEvent(trx: Tx, batchId: string, actorId: string | null, kind: string, documentId: string | null, details: Record<string, unknown>): Promise<void> {
    const at = await this.clock.now(trx);
    await sql`insert into disposition_event (tenant_id, id, batch_id, at, actor_id, kind, document_id, details)
              values (app_current_tenant(), ${newId()}::uuid, ${batchId}::uuid, ${at}, ${actorId}::uuid, ${kind}, ${documentId}::uuid, ${JSON.stringify(details)}::jsonb)`.execute(trx);
  }

  private async enqueueExecute(trx: Tx, batchId: string, userId: string | null): Promise<void> {
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    await this.queue.createQueue(DISPOSITION_EXECUTE);
    await this.queue.send(DISPOSITION_EXECUTE, { batchId }, { tenantId: this.ctx.requireTenant().id, ...(userId ? { userId } : {}), tx: trx, singletonKey: `disposition:${batchId}` });
  }

  // ---- executor ----

  /**
   * Runs an approved batch (the `disposition.execute` job; safe to run again after a crash: it resumes the pending items).
   * Every item runs in its own transaction; one failing item never stops the batch.
   */
  async executeBatch(tenantId: string, batchId: string): Promise<DispositionBatch['status'] | 'ignored'> {
    const run = <T>(fn: (trx: Tx) => Promise<T>) => this.database.db.tx({ tenantId }, fn);
    const started = await run(async (trx) => {
      const b = (await sql<BatchRow>`select ${BATCH_COLS} from disposition_batch where id = ${batchId}::uuid for update`.execute(trx)).rows[0];
      if (!b || (b.status !== 'approved' && b.status !== 'executing')) return null;
      if (b.status === 'approved') {
        const now = await this.clock.now(trx);
        await sql`update disposition_batch set status = 'executing', started_at = ${now}, row_version = row_version + 1 where id = ${batchId}::uuid`.execute(trx);
        await this.logEvent(trx, batchId, null, 'executing', null, { code: b.code });
        await this.audit.record(trx, { action: 'disposition_batch.executing', resourceType: 'disposition_batch', resourceId: batchId, actor: { type: 'system', id: null }, details: { code: b.code } });
      }
      return b;
    });
    if (!started) return 'ignored';
    const actorId = started.approved_by ?? started.requested_by;
    const pending = await run(async (trx) => (await sql<{ id: string }>`select id from disposition_item where batch_id = ${batchId}::uuid and status = 'pending' and open order by document_name, id`.execute(trx)).rows.map((r) => r.id));
    for (const itemId of pending) {
      try {
        await run((trx) => this.executeItem(trx, started, itemId, actorId));
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        this.#log.error(`${tenantId}: disposition item ${itemId} failed: ${message}`);
        await run(async (trx) => {
          const doc = (await sql<{ document_id: string }>`select document_id from disposition_item where id = ${itemId}::uuid`.execute(trx)).rows[0]?.document_id ?? null;
          const at = await this.clock.now(trx);
          await sql`update disposition_item set status = 'failed', open = false, reason = ${JSON.stringify({ code: 'ERROR', message })}::jsonb, executed_at = ${at} where id = ${itemId}::uuid`.execute(trx);
          await this.logEvent(trx, batchId, actorId, 'item_failed', doc, { message });
        });
      }
    }
    return run(async (trx) => {
      const counts = (await sql<{ status: string; n: string }>`select status, count(*) as n from disposition_item where batch_id = ${batchId}::uuid group by 1`.execute(trx)).rows;
      const n = (s: string) => Number(counts.find((c) => c.status === s)?.n ?? 0);
      const status = n('failed') > 0 ? 'partially_failed' : 'done';
      const at = await this.clock.now(trx);
      await sql`update disposition_batch set status = ${status}, finished_at = ${at}, row_version = row_version + 1 where id = ${batchId}::uuid`.execute(trx);
      const details = { code: started.code, done: n('done'), skipped: n('skipped'), failed: n('failed') };
      await this.logEvent(trx, batchId, null, status, null, details);
      await this.audit.record(trx, { action: `disposition_batch.${status}`, resourceType: 'disposition_batch', resourceId: batchId, actor: { type: 'system', id: null }, details });
      return status;
    });
  }

  private async executeItem(trx: Tx, batch: BatchRow, itemId: string, actorId: string | null): Promise<void> {
    const item = (
      await sql<{ id: string; document_id: string; schedule_code: string; schedule_id: string | null; action: string; due_at: Date; status: string }>`
        select id, document_id, schedule_code, schedule_id, action, due_at, status from disposition_item where id = ${itemId}::uuid for update`.execute(trx)
    ).rows[0];
    if (!item || item.status !== 'pending') return;
    const actor: AuditActor = { type: 'user', id: actorId };
    const now = await this.clock.now(trx);
    const skip = async (reason: DispositionReason): Promise<void> => {
      await sql`update disposition_item set status = 'skipped', open = false, reason = ${JSON.stringify(reason)}::jsonb, executed_at = ${now} where id = ${itemId}::uuid`.execute(trx);
      await this.logEvent(trx, batch.id, actorId, 'item_skipped', item.document_id, { reason });
    };
    // The document row lock is the one a hold insert takes: a hold applied a moment ago is seen below.
    const doc = await trx
      .selectFrom('document')
      .select(['id', 'name', 'status', 'deleted_at', 'folder_id', 'is_record', 'template_id', 'disposition_due_at', 'retention_schedule_id'])
      .where('id', '=', item.document_id)
      .forUpdate()
      .executeTakeFirst();
    if (!doc || doc.deleted_at) return skip({ code: 'DOCUMENT_GONE' });
    if (!['active', 'retained', 'disposition_pending'].includes(doc.status)) return skip({ code: 'NOT_ELIGIBLE', status: doc.status });
    const holds = await activeHoldsOf(trx, doc.id, doc.folder_id);
    if (holds.length) return skip({ code: 'LEGAL_HOLD_ACTIVE', holds });
    if (item.action !== 'destroy') return skip({ code: 'ACTION_NOT_SUPPORTED' });
    if (!doc.disposition_due_at || doc.disposition_due_at > now || doc.retention_schedule_id !== item.schedule_id) return skip({ code: 'NOT_DUE' });

    // Evidence for the stub and the certificate, collected before the content goes.
    const versions = await trx.selectFrom('document_version').select(['version_no', 'original_blob_sha256', 'original_filename', 'size_bytes']).where('document_id', '=', doc.id).orderBy('version_no').execute();
    const pages = await sql<{ n: string }>`select count(*) as n from page where version_id in (select id from document_version where document_id = ${doc.id}::uuid)`.execute(trx);
    const pageCount = Number(pages.rows[0]?.n ?? 0);
    const folder = await trx.selectFrom('folder').select('path').where('id', '=', doc.folder_id).executeTakeFirst();
    const folderPath = folder ? ((await folderDisplayPaths(trx, [folder.path as string])).get(folder.path as string) ?? null) : null;
    const tpl = doc.template_id ? await trx.selectFrom('template').select('name').where('id', '=', doc.template_id).executeTakeFirst() : undefined;
    const sched = item.schedule_id ? await trx.selectFrom('retention_schedule').select('name').where('id', '=', item.schedule_id).executeTakeFirst() : undefined;
    const people = await this.users.summaries(trx, [batch.requested_by, batch.approved_by]);

    if (doc.status !== 'disposition_pending') await this.lifecycle.transition(trx, doc.id, 'disposition_pending', { actor, details: { batchId: batch.id, scheduleCode: item.schedule_code } });
    const purged = (await sql<{ r: { versions: number; pages: number; renditions: number } }>`select purge_document_content(${doc.id}::uuid) as r`.execute(trx)).rows[0]!.r;
    await this.lifecycle.transition(trx, doc.id, 'disposed', {
      actor,
      details: { name: doc.name, batchId: batch.id, batchCode: batch.code, scheduleCode: item.schedule_code, wasRecord: doc.is_record, ...purged },
    });
    const certificateNo = `COD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${doc.id.replace(/-/g, '').slice(-8).toUpperCase()}`;
    const pdf = await renderCertificate({
      certificateNo,
      documentId: doc.id,
      documentName: doc.name,
      folderPath,
      templateName: tpl?.name ?? null,
      wasRecord: doc.is_record,
      scheduleCode: item.schedule_code,
      scheduleName: sched?.name ?? null,
      action: item.action,
      dueAt: item.due_at,
      disposedAt: now,
      batchCode: batch.code,
      batchId: batch.id,
      requestedBy: batch.requested_by ? (people.get(batch.requested_by)?.displayName ?? null) : null,
      approvedBy: batch.approved_by ? (people.get(batch.approved_by)?.displayName ?? null) : null,
      autoApproved: batch.auto_approved,
      versions: versions.map((v) => ({ versionNo: v.version_no, sha256: v.original_blob_sha256, filename: v.original_filename, sizeBytes: v.size_bytes === null ? null : Number(v.size_bytes) })),
      pageCount,
    });
    const evidence = versions.map((v) => ({ versionNo: v.version_no, sha256: v.original_blob_sha256 }));
    const totalSize = versions.reduce((a, v) => a + Number(v.size_bytes ?? 0), 0);
    await sql`
      insert into document_disposition (tenant_id, id, document_id, batch_id, batch_code, name, folder_path, template_name, schedule_id, schedule_code, schedule_name, action, was_record,
                                        disposed_at, approved_by, version_count, page_count, size_bytes, evidence, certificate_no, certificate_pdf)
      values (app_current_tenant(), ${newId()}::uuid, ${doc.id}::uuid, ${batch.id}::uuid, ${batch.code}, ${doc.name}, ${folderPath}, ${tpl?.name ?? null}, ${item.schedule_id}::uuid, ${item.schedule_code},
              ${sched?.name ?? null}, ${item.action}, ${doc.is_record}, ${now}, ${batch.approved_by ?? batch.requested_by}::uuid, ${versions.length}, ${pageCount}, ${totalSize},
              ${JSON.stringify(evidence)}::jsonb, ${certificateNo}, ${Buffer.from(pdf)})`.execute(trx);
    await sql`update disposition_item set status = 'done', open = false, executed_at = ${now} where id = ${itemId}::uuid`.execute(trx);
    await this.logEvent(trx, batch.id, actorId, 'item_done', doc.id, { certificateNo, ...purged });
  }

  // ---- the stub and the certificate ----

  async stub(documentId: string): Promise<DocumentDisposition> {
    return this.db.read(async (trx) => {
      await this.access.loadIn(trx, documentId, Rights.READ_META, { version: 'none' });
      const r = (
        await sql<{
          document_id: string;
          batch_id: string;
          batch_code: string;
          name: string;
          folder_path: string | null;
          template_name: string | null;
          schedule_code: string;
          schedule_name: string | null;
          action: 'destroy';
          was_record: boolean;
          disposed_at: Date;
          approved_by: string | null;
          version_count: number;
          page_count: number;
          size_bytes: string;
          certificate_no: string;
        }>`select document_id, batch_id, batch_code, name, folder_path, template_name, schedule_code, schedule_name, action, was_record, disposed_at, approved_by, version_count, page_count,
                  size_bytes::text, certificate_no from document_disposition where document_id = ${documentId}::uuid`.execute(trx)
      ).rows[0];
      if (!r) throw new AppError('NOT_FOUND', 'This document has not been disposed');
      const users = await this.users.summaries(trx, [r.approved_by]);
      return {
        documentId: r.document_id,
        name: r.name,
        folderPath: r.folder_path,
        templateName: r.template_name,
        scheduleCode: r.schedule_code,
        scheduleName: r.schedule_name,
        action: r.action,
        wasRecord: r.was_record,
        disposedAt: r.disposed_at.toISOString(),
        batch: { id: r.batch_id, code: r.batch_code },
        approvedBy: r.approved_by ? (users.get(r.approved_by) ?? null) : null,
        versionCount: r.version_count,
        pageCount: r.page_count,
        sizeBytes: Number(r.size_bytes),
        certificateNo: r.certificate_no,
        certificateUrl: `/api/v1/documents/${r.document_id}/disposition-certificate`,
      };
    });
  }

  async certificate(documentId: string): Promise<{ pdf: Buffer; certificateNo: string }> {
    return this.db.tx(async (trx) => {
      await this.access.loadIn(trx, documentId, Rights.READ_META, { version: 'none' });
      const r = (await sql<{ certificate_no: string; certificate_pdf: Buffer }>`select certificate_no, certificate_pdf from document_disposition where document_id = ${documentId}::uuid`.execute(trx)).rows[0];
      if (!r) throw new AppError('NOT_FOUND', 'This document has not been disposed');
      await this.audit.record(trx, { action: 'document.disposition_certificate_downloaded', resourceType: 'document', resourceId: documentId, documentId, details: { certificateNo: r.certificate_no } });
      return { pdf: r.certificate_pdf, certificateNo: r.certificate_no };
    });
  }
}
