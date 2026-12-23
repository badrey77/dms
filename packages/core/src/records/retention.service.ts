import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type AssignRetention,
  type AssignRetentionResult,
  type CreateRetentionSchedule,
  type ListRetentionSchedulesQuery,
  type RetentionAssignment,
  type RetentionAssignmentList,
  type RetentionImpact,
  type RetentionSchedule,
  type RetentionSchedulePage,
  type RetentionTargetType,
  type UpdateRetentionSchedule,
} from '@dms/contracts';
import { Rights } from '@dms/domain/rights';
import { computeRetentionClock, formatPeriod, parsePeriod, resolveRetention, type RetentionAction, type RetentionPeriod, type RetentionTrigger } from '@dms/domain/retention';
import { sql, type Tx } from '@dms/db';
import { defineQueue, type JobQueue } from '@dms/queue';
import { AuditService } from '../audit/audit.service.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { TenantDb } from '../platform/database.js';
import { Clock } from '../platform/clock.js';
import { AppError } from '../platform/errors.js';
import { DocumentAccessService } from '../repository/document-access.service.js';
import { checkIfMatch, folderDisplayPaths } from '../repository/documents.service.js';

export const RECORDS_ADMIN_PERMISSION = 'records.manage';

/** What a recompute covers. `document` ids are exact; the others enumerate documents by keyset pages of {@link RECOMPUTE_BATCH}. */
export type RecomputeScope =
  | { kind: 'document'; id: string }
  | { kind: 'folder'; id: string }
  | { kind: 'template'; id: string }
  | { kind: 'schedule'; id: string }
  | { kind: 'all' };

export const RETENTION_RECOMPUTE = defineQueue<{ scope: RecomputeScope }>('retention.recompute', { retryLimit: 2, retryDelay: 10, expireInSeconds: 30 * 60 });
export const RECOMPUTE_BATCH = 1000;
/** Up to this many documents are recomputed inside the request that changed the assignment; more go to the job. */
export const RECOMPUTE_INLINE_MAX = 2000;

const SCHEDULE_COLS = ['id', 'code', 'name', 'description', 'trigger_event', 'period', 'action', 'approval_required', 'created_at', 'updated_at', 'row_version'] as const;
interface ScheduleRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  trigger_event: RetentionTrigger;
  period: string;
  action: RetentionAction;
  approval_required: boolean;
  created_at: Date;
  updated_at: Date;
  row_version: number;
}
const ListCursor = z.object({ c: z.string(), id: z.uuid() });

const toParts = (p: RetentionPeriod) => ({ years: p.years, months: p.months, days: p.days });

export interface ScheduleResult {
  item: RetentionSchedule;
  etag: number;
}

/**
 * Retention schedules, their assignments and the retention clock (T14.01, T14.02, D-25). Schedules and assignments need
 * `records.manage`; a per-document assignment also needs the `manageRecords` right on the document. Changes recompute the
 * affected documents: inline up to {@link RECOMPUTE_INLINE_MAX} documents, otherwise by the `retention.recompute` job.
 */
@Injectable()
export class RetentionService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly access: DocumentAccessService,
    private readonly clock: Clock,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue | undefined,
  ) {}

  // ---- schedules ----

  async list(q: ListRetentionSchedulesQuery): Promise<RetentionSchedulePage> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule' });
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    return this.db.read(async (trx) => {
      let sel = trx.selectFrom('retention_schedule').select(SCHEDULE_COLS);
      if (q.q) sel = sel.where((eb) => eb.or([eb('code', 'ilike', `%${q.q}%`), eb('name', 'ilike', `%${q.q}%`)]));
      if (cursor) sel = sel.where(sql<boolean>`(lower(code), id) > (${cursor.c}, ${cursor.id}::uuid)`);
      const rows = (await sel.orderBy(sql`lower(code)`).orderBy('id').limit(q.limit + 1).execute()) as ScheduleRow[];
      const page = rows.slice(0, q.limit);
      const counts = await this.counts(trx, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items: page.map((r) => this.toDto(r, counts.get(r.id))), nextCursor: rows.length > q.limit && last ? encodeCursor({ c: last.code.toLowerCase(), id: last.id }) : null };
    });
  }

  async get(id: string): Promise<ScheduleResult> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    return this.db.read((trx) => this.load(trx, id));
  }

  async create(input: CreateRetentionSchedule): Promise<ScheduleResult> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule' });
    const me = this.ctx.requirePrincipal().userId;
    const period = this.periodOf(input.period, input.periodParts);
    return this.db.tx(async (trx) => {
      const dup = await trx.selectFrom('retention_schedule').select('id').where(sql<boolean>`lower(code) = lower(${input.code})`).executeTakeFirst();
      if (dup) throw new AppError('NAME_CONFLICT', `A retention schedule with code ${input.code} already exists`);
      const id = newId();
      await trx
        .insertInto('retention_schedule')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id,
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          trigger_event: input.trigger,
          period: formatPeriod(period),
          action: input.action,
          approval_required: input.approvalRequired,
          created_by: me,
        })
        .execute();
      await this.audit.record(trx, {
        action: 'retention_schedule.created',
        resourceType: 'retention_schedule',
        resourceId: id,
        details: { code: input.code, name: input.name, trigger: input.trigger, period: formatPeriod(period), scheduleAction: input.action, approvalRequired: input.approvalRequired },
      });
      return this.load(trx, id);
    });
  }

  async update(id: string, ifMatch: string | undefined, input: UpdateRetentionSchedule): Promise<ScheduleResult> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    return this.db.tx(async (trx) => {
      const cur = await this.lock(trx, id);
      checkIfMatch(ifMatch, cur.row_version, 'retention schedule');
      const period = input.period !== undefined || input.periodParts !== undefined ? this.periodOf(input.period, input.periodParts) : null;
      const set: Record<string, unknown> = {};
      if (input.name !== undefined) set.name = input.name;
      if (input.description !== undefined) set.description = input.description;
      if (input.trigger !== undefined) set.trigger_event = input.trigger;
      if (period) set.period = formatPeriod(period);
      if (input.action !== undefined) set.action = input.action;
      if (input.approvalRequired !== undefined) set.approval_required = input.approvalRequired;
      const clockChanged = (input.trigger !== undefined && input.trigger !== cur.trigger_event) || (period !== null && formatPeriod(period) !== cur.period);
      await trx
        .updateTable('retention_schedule')
        .set({ ...set, row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, {
        action: 'retention_schedule.updated',
        resourceType: 'retention_schedule',
        resourceId: id,
        details: { code: cur.code, changed: Object.keys(set), ...(period ? { period: formatPeriod(period), oldPeriod: cur.period } : {}) },
      });
      if (clockChanged) await this.recompute(trx, { kind: 'schedule', id });
      return this.load(trx, id);
    });
  }

  async remove(id: string): Promise<void> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    await this.db.tx(async (trx) => {
      const cur = await this.lock(trx, id);
      const counts = (await this.counts(trx, [id])).get(id)!;
      if (counts.templates + counts.folders + counts.documents > 0) {
        throw new AppError('CONFLICT', 'The schedule is still assigned: remove its assignments first', { assignments: counts });
      }
      await trx.deleteFrom('retention_schedule').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'retention_schedule.deleted', resourceType: 'retention_schedule', resourceId: id, details: { code: cur.code } });
    });
  }

  // ---- assignments ----

  async assignments(id: string): Promise<RetentionAssignmentList> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    return this.db.read(async (trx) => {
      await this.load(trx, id);
      const items: RetentionAssignment[] = [];
      const tpl = await trx.selectFrom('template').select(['id', 'name']).where('default_retention_schedule_id', '=', id).orderBy('name').execute();
      for (const t of tpl) items.push({ scheduleId: id, targetType: 'template', targetId: t.id, targetName: t.name, targetPath: null, createdAt: new Date(0).toISOString() });
      const rows = await trx
        .selectFrom('retention_assignment as a')
        .leftJoin('folder as f', (j) => j.onRef('f.id', '=', 'a.target_id').on('a.target_type', '=', 'folder'))
        .leftJoin('document as d', (j) => j.onRef('d.id', '=', 'a.target_id').on('a.target_type', '=', 'document'))
        .leftJoin('folder as df', 'df.id', 'd.folder_id')
        .select(['a.target_type', 'a.target_id', 'a.created_at', 'f.name as folder_name', 'f.path as folder_path', 'd.name as doc_name', 'df.path as doc_folder_path'])
        .where('a.schedule_id', '=', id)
        .orderBy('a.created_at')
        .orderBy('a.id')
        .limit(500)
        .execute();
      const paths = await folderDisplayPaths(trx, rows.flatMap((r) => [r.folder_path, r.doc_folder_path]).filter((p): p is string => typeof p === 'string'));
      for (const r of rows) {
        const isFolder = r.target_type === 'folder';
        items.push({
          scheduleId: id,
          targetType: r.target_type as RetentionTargetType,
          targetId: r.target_id,
          targetName: (isFolder ? r.folder_name : r.doc_name) ?? null,
          targetPath: isFolder ? (r.folder_path ? (paths.get(r.folder_path) ?? null) : null) : r.doc_folder_path ? (paths.get(r.doc_folder_path) ?? null) : null,
          createdAt: r.created_at.toISOString(),
        });
      }
      return { items };
    });
  }

  /** Assigns the schedule to a template, a folder (inherited) or a document, replacing the target's current assignment. */
  async assign(id: string, input: AssignRetention): Promise<AssignRetentionResult> {
    const me = (await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id })).userId;
    return this.db.tx(async (trx) => {
      const sched = await this.lock(trx, id);
      const target = await this.checkTarget(trx, input.targetType, input.targetId);
      let replaced: string | null = null;
      if (input.targetType === 'template') {
        const t = await trx.selectFrom('template').select('default_retention_schedule_id').where('id', '=', input.targetId).forUpdate().executeTakeFirstOrThrow();
        replaced = t.default_retention_schedule_id;
        await trx.updateTable('template').set({ default_retention_schedule_id: id }).where('id', '=', input.targetId).execute();
      } else {
        const prev = await trx.selectFrom('retention_assignment').select(['id', 'schedule_id']).where('target_type', '=', input.targetType).where('target_id', '=', input.targetId).forUpdate().executeTakeFirst();
        replaced = prev?.schedule_id ?? null;
        if (prev) await trx.updateTable('retention_assignment').set({ schedule_id: id, created_by: me }).where('id', '=', prev.id).execute();
        else {
          await trx
            .insertInto('retention_assignment')
            .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), schedule_id: id, target_type: input.targetType, target_id: input.targetId, created_by: me })
            .execute();
        }
      }
      await this.audit.record(trx, {
        action: 'retention_schedule.assigned',
        resourceType: 'retention_schedule',
        resourceId: id,
        ...(input.targetType === 'document' ? { documentId: input.targetId } : {}),
        details: { code: sched.code, targetType: input.targetType, targetId: input.targetId, targetName: target.name, replacedScheduleId: replaced },
      });
      const done = await this.recompute(trx, { kind: input.targetType, id: input.targetId });
      return {
        scheduleId: id,
        targetType: input.targetType,
        targetId: input.targetId,
        targetName: target.name,
        targetPath: target.path,
        createdAt: new Date().toISOString(),
        replacedScheduleId: replaced && replaced !== id ? replaced : null,
        recomputeQueued: !done,
      };
    });
  }

  async unassign(id: string, targetType: RetentionTargetType, targetId: string): Promise<void> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    await this.db.tx(async (trx) => {
      const sched = await this.lock(trx, id);
      await this.checkTarget(trx, targetType, targetId, true);
      if (targetType === 'template') {
        const r = await trx.updateTable('template').set({ default_retention_schedule_id: null }).where('id', '=', targetId).where('default_retention_schedule_id', '=', id).executeTakeFirst();
        if (Number(r.numUpdatedRows) === 0) throw new AppError('NOT_FOUND', 'The schedule is not assigned to this target');
      } else {
        const r = await trx.deleteFrom('retention_assignment').where('target_type', '=', targetType).where('target_id', '=', targetId).where('schedule_id', '=', id).executeTakeFirst();
        if (Number(r.numDeletedRows) === 0) throw new AppError('NOT_FOUND', 'The schedule is not assigned to this target');
      }
      await this.audit.record(trx, {
        action: 'retention_schedule.unassigned',
        resourceType: 'retention_schedule',
        resourceId: id,
        ...(targetType === 'document' ? { documentId: targetId } : {}),
        details: { code: sched.code, targetType, targetId },
      });
      await this.recompute(trx, { kind: targetType, id: targetId });
    });
  }

  /**
   * Dry run of an assignment (T14.01): how many documents would get this schedule, how many of those change schedule,
   * and how many keep a nearer assignment (document, or a nearer folder). Nothing is written.
   */
  async impact(id: string, input: AssignRetention): Promise<RetentionImpact> {
    await this.authz.requirePermission(RECORDS_ADMIN_PERMISSION, { type: 'retention_schedule', id });
    return this.db.read(async (trx) => {
      await this.load(trx, id);
      await this.checkTarget(trx, input.targetType, input.targetId, true);
      const t = input.targetId;
      const scope =
        input.targetType === 'document'
          ? sql`d.id = ${t}::uuid`
          : input.targetType === 'template'
            ? sql`d.template_id = ${t}::uuid`
            : sql`df.path <@ (select path from folder where id = ${t}::uuid)`;
      // Level of the folder being assigned (0 for the other targets): a folder assignment is overridden by a deeper one.
      const targetLevel = input.targetType === 'folder' ? sql`(select nlevel(path) from folder where id = ${t}::uuid)` : sql`0`;
      const rows = await sql<{ id: string; name: string; folder_path: string; current_code: string | null; cls: 'affected' | 'overridden' | 'unchanged'; changing: boolean }>`
        with scoped as (
          select d.id, d.name, d.retention_schedule_id, df.path as folder_path,
                 exists (select 1 from retention_assignment a where a.target_type = 'document' and a.target_id = d.id) as has_doc,
                 (select max(nlevel(f.path))
                    from folder f join retention_assignment a on a.target_type = 'folder' and a.target_id = f.id
                   where f.path @> df.path) as nearest_lvl
            from document d join folder df on df.id = d.folder_id
           where d.deleted_at is null and d.status not in ('trashed', 'disposed') and ${scope}
        ), cls as (
          select s.*,
                 case
                   when ${input.targetType} <> 'document' and s.has_doc then 'overridden'
                   when ${input.targetType} = 'folder' and coalesce(s.nearest_lvl, 0) > ${targetLevel} then 'overridden'
                   when ${input.targetType} = 'template' and s.nearest_lvl is not null then 'overridden'
                   when s.retention_schedule_id = ${id}::uuid then 'unchanged'
                   else 'affected'
                 end as cls
            from scoped s
        )
        select c.id, c.name, c.folder_path::text, rs.code as current_code, c.cls,
               (c.retention_schedule_id is not null and c.retention_schedule_id <> ${id}::uuid) as changing
          from cls c left join retention_schedule rs on rs.id = c.retention_schedule_id
         order by (c.cls = 'affected') desc, c.name, c.id`.execute(trx);
      const all = rows.rows;
      const affected = all.filter((r) => r.cls === 'affected');
      const sample = affected.slice(0, 10);
      const paths = await folderDisplayPaths(trx, sample.map((s) => s.folder_path));
      return {
        scheduleId: id,
        targetType: input.targetType,
        targetId: t,
        inScope: all.length,
        affected: affected.length,
        changing: affected.filter((r) => r.changing).length,
        overridden: all.filter((r) => r.cls === 'overridden').length,
        unchanged: all.filter((r) => r.cls === 'unchanged').length,
        sample: sample.map((s) => ({ id: s.id, name: s.name, folderPath: paths.get(s.folder_path) ?? '/', currentScheduleCode: s.current_code })),
      };
    });
  }

  // ---- the clock ----

  /**
   * Recomputes the scope inline when it is small, else queues `retention.recompute` (the job calls {@link recomputeScope}).
   * Returns true when it was done inline.
   */
  async recompute(trx: Tx, scope: RecomputeScope): Promise<boolean> {
    const n = await this.countScope(trx, scope, RECOMPUTE_INLINE_MAX + 1);
    if (n <= RECOMPUTE_INLINE_MAX) {
      await this.recomputeScope(trx, scope);
      return true;
    }
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    await this.queue.createQueue(RETENTION_RECOMPUTE);
    await this.queue.send(RETENTION_RECOMPUTE, { scope }, { tenantId: this.ctx.requireTenant().id, userId: this.ctx.requirePrincipal().userId, tx: trx });
    return false;
  }

  /** The worker side: every document of the scope in keyset pages of {@link RECOMPUTE_BATCH}. Idempotent. Returns the number of changed documents. */
  async recomputeScope(trx: Tx, scope: RecomputeScope): Promise<number> {
    let after = '00000000-0000-0000-0000-000000000000';
    let changed = 0;
    for (;;) {
      const ids = await this.scopeIds(trx, scope, after, RECOMPUTE_BATCH);
      if (!ids.length) return changed;
      changed += await this.recomputeDocuments(trx, ids);
      after = ids[ids.length - 1]!;
      if (ids.length < RECOMPUTE_BATCH) return changed;
    }
  }

  /** Resolves the effective schedule and the clock of the given documents and writes the ones that changed. */
  async recomputeDocuments(trx: Tx, ids: readonly string[]): Promise<number> {
    if (!ids.length) return 0;
    const arr = sql.val([...ids]);
    const docs = (
      await sql<{
        id: string;
        template_id: string | null;
        created_at: Date;
        filed_at: Date | null;
        declared_at: Date | null;
        retention_schedule_id: string | null;
        retention_source: string | null;
        retention_source_id: string | null;
        retention_start_at: Date | null;
        disposition_due_at: Date | null;
      }>`select id, template_id, created_at, filed_at, declared_at, retention_schedule_id, retention_source, retention_source_id, retention_start_at, disposition_due_at
           from document where id = any(${arr}::uuid[]) and deleted_at is null and status <> 'disposed' order by id for update`.execute(trx)
    ).rows;
    if (!docs.length) return 0;
    const docAssign = new Map(
      (await trx.selectFrom('retention_assignment').select(['target_id', 'schedule_id']).where('target_type', '=', 'document').where(sql<boolean>`target_id = any(${arr}::uuid[])`).execute()).map((r) => [r.target_id, r.schedule_id]),
    );
    const chainRows = (
      await sql<{ doc_id: string; folder_id: string; schedule_id: string | null }>`
        select d.id as doc_id, f.id as folder_id, a.schedule_id
          from document d
          join folder df on df.id = d.folder_id
          join folder f on f.path @> df.path
          left join retention_assignment a on a.target_type = 'folder' and a.target_id = f.id
         where d.id = any(${arr}::uuid[])
         order by d.id, nlevel(f.path) desc`.execute(trx)
    ).rows;
    const chains = new Map<string, { folderId: string; scheduleId: string | null }[]>();
    for (const r of chainRows) (chains.get(r.doc_id) ?? chains.set(r.doc_id, []).get(r.doc_id)!).push({ folderId: r.folder_id, scheduleId: r.schedule_id });
    const templateIds = [...new Set(docs.map((d) => d.template_id).filter((t): t is string => !!t))];
    const tplSched = new Map(
      templateIds.length
        ? (await trx.selectFrom('template').select(['id', 'default_retention_schedule_id']).where(sql<boolean>`id = any(${sql.val(templateIds)}::uuid[])`).execute()).map((t) => [t.id, t.default_retention_schedule_id])
        : [],
    );
    const schedules = new Map(((await trx.selectFrom('retention_schedule').select(['id', 'trigger_event', 'period']).execute()) as { id: string; trigger_event: RetentionTrigger; period: string }[]).map((s) => [s.id, s]));
    const now = await this.clock.now(trx);
    let changed = 0;
    for (const d of docs) {
      const resolved = resolveRetention({
        documentId: d.id,
        documentScheduleId: docAssign.get(d.id) ?? null,
        folderChain: chains.get(d.id) ?? [],
        templateId: d.template_id,
        templateScheduleId: d.template_id ? (tplSched.get(d.template_id) ?? null) : null,
      });
      const sched = resolved ? schedules.get(resolved.scheduleId) : undefined;
      const period = sched ? parsePeriod(sched.period) : null;
      const clock = sched && period ? computeRetentionClock({ trigger: sched.trigger_event, period, createdAt: d.created_at, filedAt: d.filed_at, declaredAt: d.declared_at }) : null;
      const next = {
        schedule: sched ? resolved!.scheduleId : null,
        source: sched ? resolved!.source : null,
        sourceId: sched ? resolved!.sourceId : null,
        start: clock?.startAt ?? null,
        due: clock?.dueAt ?? null,
      };
      const same =
        next.schedule === d.retention_schedule_id &&
        next.source === d.retention_source &&
        next.sourceId === d.retention_source_id &&
        (next.start?.getTime() ?? null) === (d.retention_start_at?.getTime() ?? null) &&
        (next.due?.getTime() ?? null) === (d.disposition_due_at?.getTime() ?? null);
      if (same) continue;
      await trx
        .updateTable('document')
        .set({
          retention_schedule_id: next.schedule,
          retention_source: next.source,
          retention_source_id: next.sourceId,
          retention_start_at: next.start,
          disposition_due_at: next.due,
          retention_computed_at: next.schedule ? now : null,
        })
        .where('id', '=', d.id)
        .execute();
      changed++;
    }
    return changed;
  }

  private async scopeIds(trx: Tx, scope: RecomputeScope, after: string, limit: number): Promise<string[]> {
    const base = sql`d.deleted_at is null and d.status <> 'disposed' and d.id > ${after}::uuid`;
    let rows: { id: string }[];
    switch (scope.kind) {
      case 'document':
        rows = (await sql<{ id: string }>`select d.id from document d where d.id = ${scope.id}::uuid and ${base} limit ${limit}`.execute(trx)).rows;
        break;
      case 'folder':
        rows = (
          await sql<{ id: string }>`select d.id from document d join folder f on f.id = d.folder_id
            where f.path <@ (select path from folder where id = ${scope.id}::uuid) and ${base} order by d.id limit ${limit}`.execute(trx)
        ).rows;
        break;
      case 'template':
        rows = (await sql<{ id: string }>`select d.id from document d where d.template_id = ${scope.id}::uuid and ${base} order by d.id limit ${limit}`.execute(trx)).rows;
        break;
      case 'schedule':
        rows = (await sql<{ id: string }>`select d.id from document d where d.retention_schedule_id = ${scope.id}::uuid and ${base} order by d.id limit ${limit}`.execute(trx)).rows;
        break;
      default:
        rows = (await sql<{ id: string }>`select d.id from document d where ${base} order by d.id limit ${limit}`.execute(trx)).rows;
    }
    return rows.map((r) => r.id);
  }

  private async countScope(trx: Tx, scope: RecomputeScope, cap: number): Promise<number> {
    const base = sql`d.deleted_at is null and d.status <> 'disposed'`;
    const q =
      scope.kind === 'document'
        ? sql`select 1 from document d where d.id = ${scope.id}::uuid and ${base} limit ${cap}`
        : scope.kind === 'folder'
          ? sql`select 1 from document d join folder f on f.id = d.folder_id where f.path <@ (select path from folder where id = ${scope.id}::uuid) and ${base} limit ${cap}`
          : scope.kind === 'template'
            ? sql`select 1 from document d where d.template_id = ${scope.id}::uuid and ${base} limit ${cap}`
            : scope.kind === 'schedule'
              ? sql`select 1 from document d where d.retention_schedule_id = ${scope.id}::uuid and ${base} limit ${cap}`
              : sql`select 1 from document d where ${base} limit ${cap}`;
    return (await sql<{ n: number }>`select count(*)::int as n from (${q}) x`.execute(trx)).rows[0]?.n ?? 0;
  }

  // ---- internals ----

  private periodOf(period: string | undefined, parts: { years: number; months: number; days: number } | undefined): RetentionPeriod {
    const p = parts ?? (period ? parsePeriod(period) : null);
    if (!p || p.years + p.months + p.days <= 0) throw new AppError('VALIDATION_FAILED', 'The retention period must be at least one day', { errors: [{ path: 'period', message: 'Use an ISO 8601 period such as P7Y' }] });
    return p;
  }

  private async checkTarget(trx: Tx, type: RetentionTargetType, id: string, readOnly = false): Promise<{ name: string | null; path: string | null }> {
    if (type === 'template') {
      const t = await trx.selectFrom('template').select(['name', 'status']).where('id', '=', id).executeTakeFirst();
      if (!t) throw new AppError('VALIDATION_FAILED', 'Unknown template', { errors: [{ path: 'targetId', message: 'Template not found' }] });
      if (!readOnly && t.status === 'retired') throw new AppError('RECORD_RULE_FAILED', 'A retired template cannot get a retention schedule');
      return { name: t.name, path: null };
    }
    if (type === 'folder') {
      const f = await trx.selectFrom('folder').select(['name', 'path']).where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
      if (!f) throw new AppError('VALIDATION_FAILED', 'Unknown folder', { errors: [{ path: 'targetId', message: 'Folder not found' }] });
      return { name: f.name, path: (await folderDisplayPaths(trx, [f.path as string])).get(f.path as string) ?? null };
    }
    const exists = await trx.selectFrom('document').select('id').where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
    if (!exists) throw new AppError('VALIDATION_FAILED', 'Unknown document', { errors: [{ path: 'targetId', message: 'Document not found' }] });
    // A per-document assignment also needs the manageRecords right on that document (404 without READ_META).
    const a = await this.access.loadIn(trx, id, Rights.READ_META | Rights.MANAGE_RECORDS, { version: 'none' });
    const folder = await trx.selectFrom('folder').select('path').where('id', '=', a.document.folderId).executeTakeFirst();
    return { name: a.document.name, path: folder ? ((await folderDisplayPaths(trx, [folder.path as string])).get(folder.path as string) ?? null) : null };
  }

  private async lock(trx: Tx, id: string): Promise<ScheduleRow> {
    const r = (await trx.selectFrom('retention_schedule').select(SCHEDULE_COLS).where('id', '=', id).forUpdate().executeTakeFirst()) as ScheduleRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Retention schedule not found');
    return r;
  }

  private async load(trx: Tx, id: string): Promise<ScheduleResult> {
    const r = (await trx.selectFrom('retention_schedule').select(SCHEDULE_COLS).where('id', '=', id).executeTakeFirst()) as ScheduleRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Retention schedule not found');
    const counts = await this.counts(trx, [id]);
    return { item: this.toDto(r, counts.get(id)), etag: r.row_version };
  }

  private async counts(trx: Tx, ids: readonly string[]): Promise<Map<string, { templates: number; folders: number; documents: number }>> {
    const out = new Map<string, { templates: number; folders: number; documents: number }>(ids.map((i) => [i, { templates: 0, folders: 0, documents: 0 }]));
    if (!ids.length) return out;
    const arr = sql.val([...ids]);
    const t = await sql<{ id: string; n: number }>`select default_retention_schedule_id as id, count(*)::int as n from template where default_retention_schedule_id = any(${arr}::uuid[]) group by 1`.execute(trx);
    for (const r of t.rows) out.get(r.id)!.templates = r.n;
    const a = await sql<{ id: string; type: string; n: number }>`select schedule_id as id, target_type as type, count(*)::int as n from retention_assignment where schedule_id = any(${arr}::uuid[]) group by 1, 2`.execute(trx);
    for (const r of a.rows) out.get(r.id)![r.type === 'folder' ? 'folders' : 'documents'] = r.n;
    return out;
  }

  private toDto(r: ScheduleRow, counts: { templates: number; folders: number; documents: number } | undefined): RetentionSchedule {
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      description: r.description,
      trigger: r.trigger_event,
      period: r.period,
      periodParts: toParts(parsePeriod(r.period) ?? { years: 0, months: 0, days: 0 }),
      action: r.action,
      approvalRequired: r.approval_required,
      assignments: counts ?? { templates: 0, folders: 0, documents: 0 },
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
      rowVersion: r.row_version,
    };
  }
}
