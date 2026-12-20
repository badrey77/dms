import { Injectable } from '@nestjs/common';
import { TaskCommented } from '@dms/contracts/events';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type AddTaskCommentRequest,
  type BulkCompleteTasksRequest,
  type BulkCompleteTasksResponse,
  type CompleteTaskRequest,
  type DelegateTaskRequest,
  type Task,
  type ListTasksQuery,
  type TaskComment,
  type TaskDetail,
  type TaskPage,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { Rights } from '@dms/domain/rights';
import { z } from 'zod';
import type { Principal } from '@dms/auth';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { loadFields, readValues } from '../metadata/field-values.js';
import { TenantDb } from '../platform/database.js';
import { Clock } from '../platform/clock.js';
import { AppError } from '../platform/errors.js';
import { OutboxService } from '../platform/outbox.service.js';
import { WORKFLOW_GRANT_RIGHTS, grantMask, hasActiveGrant } from '../repository/acl-grants.js';
import { DocumentAccessService } from '../repository/document-access.service.js';
import { checkIfMatch } from '../repository/documents.service.js';
import { WorkflowEngine, taskPayload, type TaskRow } from './workflow-engine.service.js';
import { TASK_FIELDS, WorkflowViews, isEligible, taskQuery, type TaskFullRow } from './workflow-views.js';

const Cursor = z.object({ d: z.string().nullable(), c: z.string(), id: z.uuid() });

export interface TaskResult<T> {
  item: T;
  etag: number;
}

/**
 * Tasks (T12.04). A task is visible to users who can read its document (else 404, like other workspaces' tasks). Views: `mine` (assigned
 * to me or claimed by me), `queue` (unclaimed group/role tasks I belong to), `all` (every task on documents I can read). Completing needs
 * assignment (user, group member or role holder) and, when claimed, being the claimer; an unclaimed group task is claimed by completing it.
 */
@Injectable()
export class TasksService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly access: DocumentAccessService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly engine: WorkflowEngine,
    private readonly views: WorkflowViews,
    private readonly users: UsersService,
    private readonly clock: Clock,
  ) {}

  // ---- reads ----

  async list(q: ListTasksQuery): Promise<TaskPage> {
    const me = this.ctx.requirePrincipal();
    const ps = this.authz.principalSetOf(me);
    const cursor = q.cursor ? decodeCursor(q.cursor, Cursor) : null;
    return this.db.read(async (trx) => {
      const readable = await this.authz.readableAclIds(trx, ps);
      const now = await this.clock.now(trx);
      // Readable through the ACL, or through an active workflow grant (a delegated or escalated task, T13.03).
      const base = () => taskQuery(trx).where(sql<boolean>`(d.acl_id = any(${sql.val(readable)}::uuid[]) or ${hasActiveGrant(ps, 'd.id')})`);
      const mineOpen = sql<boolean>`(t.status = 'open' and ((t.assignee_type = 'user' and t.assignee_id = ${me.userId}::uuid) or (t.escalated_to_type = 'user' and t.escalated_to_id = ${me.userId}::uuid) or t.claimed_by = ${me.userId}::uuid))`;
      const queueOpen = sql<boolean>`(t.status = 'open' and t.claimed_by is null and ((t.assignee_type = 'group' and t.assignee_id = any(${sql.val(me.groupIds)}::uuid[])) or (t.assignee_type = 'role' and t.assignee_id = any(${sql.val(me.roleIds)}::uuid[])) or (t.escalated_to_type = 'group' and t.escalated_to_id = any(${sql.val(me.groupIds)}::uuid[])) or (t.escalated_to_type = 'role' and t.escalated_to_id = any(${sql.val(me.roleIds)}::uuid[]))))`;
      let sel = base();
      if (q.view === 'mine') {
        sel = sel.where(q.status === 'open' ? mineOpen : q.status === 'completed' ? sql<boolean>`t.completed_by = ${me.userId}::uuid` : sql<boolean>`(${mineOpen} or t.completed_by = ${me.userId}::uuid)`);
      } else if (q.view === 'queue') {
        sel = sel.where(queueOpen);
      }
      if (q.view !== 'mine' && q.status !== 'all') sel = sel.where('t.status', '=', q.status === 'completed' ? 'completed' : 'open');
      if (q.documentId) sel = sel.where('t.document_id', '=', q.documentId);
      if (q.workflow) sel = sel.where('i.def_key', '=', q.workflow);
      if (q.overdue === true) sel = sel.where(sql<boolean>`t.status = 'open' and t.due_at < ${now}::timestamptz`);
      if (q.overdue === false) sel = sel.where(sql<boolean>`not (t.status = 'open' and t.due_at < ${now}::timestamptz)`);
      if (cursor) {
        sel = sel.where(
          sql<boolean>`(coalesce(t.due_at, 'infinity'::timestamptz), t.created_at, t.id) > (coalesce(${cursor.d}::timestamptz, 'infinity'::timestamptz), ${cursor.c}::timestamptz, ${cursor.id}::uuid)`,
        );
      }
      const rows = (await sel
        .select([...TASK_FIELDS, sql<string | null>`t.due_at::text`.as('due_text'), sql<string>`t.created_at::text`.as('created_text')])
        .orderBy(sql`coalesce(t.due_at, 'infinity'::timestamptz)`)
        .orderBy('t.created_at')
        .orderBy('t.id')
        .limit(q.limit + 1)
        .execute()) as (TaskFullRow & { due_text: string | null; created_text: string })[];
      const page = rows.slice(0, q.limit);
      const items = await this.views.tasks(trx, page, me);
      const last = page[page.length - 1];
      const count = async (where: ReturnType<typeof sql<boolean>>) => Number((await base().select((eb) => eb.fn.countAll<string>().as('n')).where(where).executeTakeFirstOrThrow()).n);
      return {
        items,
        nextCursor: rows.length > q.limit && last ? encodeCursor({ d: last.due_text, c: last.created_text, id: last.id }) : null,
        counts: {
          mine: await count(mineOpen),
          queue: await count(queueOpen),
          overdue: await count(sql<boolean>`(${mineOpen} and t.due_at < ${now}::timestamptz)`),
        },
      };
    });
  }

  async get(id: string): Promise<TaskResult<TaskDetail>> {
    const me = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const row = await this.visible(trx, id, me);
      return this.detail(trx, row, me);
    });
  }

  // ---- claim ----

  async claim(id: string, ifMatch: string | undefined): Promise<TaskResult<TaskDetail>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const full = await this.visible(trx, id, me);
      const task = (await this.engine.loadTask(trx, id, true))!;
      if (ifMatch !== undefined) checkIfMatch(ifMatch, task.row_version, 'task');
      this.requireOpen(task);
      if (task.assignee_type === 'user') throw new AppError('VALIDATION_FAILED', 'Only group and role tasks are claimed');
      if (!isEligible(task, me)) throw new AppError('TASK_NOT_ELIGIBLE');
      if (task.claimed_by && task.claimed_by !== me.userId) throw new AppError('TASK_CLAIMED', 'The task is claimed by someone else', { claimedBy: task.claimed_by });
      if (task.claimed_by !== me.userId) await this.engine.claimTask(trx, task, me.userId, true);
      return this.detail(trx, await this.visible(trx, full.id, me), me);
    });
  }

  async release(id: string, ifMatch: string | undefined): Promise<TaskResult<TaskDetail>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await this.visible(trx, id, me);
      const task = (await this.engine.loadTask(trx, id, true))!;
      if (ifMatch !== undefined) checkIfMatch(ifMatch, task.row_version, 'task');
      this.requireOpen(task);
      if (task.claimed_by && task.claimed_by !== me.userId) throw new AppError('TASK_CLAIMED', 'The task is claimed by someone else', { claimedBy: task.claimed_by });
      if (task.claimed_by === me.userId) await this.engine.claimTask(trx, task, me.userId, false);
      return this.detail(trx, await this.visible(trx, id, me), me);
    });
  }

  // ---- complete ----

  async complete(id: string, ifMatch: string | undefined, input: CompleteTaskRequest): Promise<TaskResult<TaskDetail>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await this.visible(trx, id, me);
      const task = (await this.engine.loadTask(trx, id, true))!;
      if (ifMatch !== undefined) checkIfMatch(ifMatch, task.row_version, 'task');
      this.requireOpen(task);
      if (!isEligible(task, me)) throw new AppError('TASK_NOT_ELIGIBLE');
      if (task.claimed_by && task.claimed_by !== me.userId) throw new AppError('TASK_CLAIMED', 'The task is claimed by someone else', { claimedBy: task.claimed_by });
      const comment = input.comment?.trim() ? input.comment.trim() : null;
      await this.engine.completeTask(trx, task, input.outcome, comment, { type: 'user', id: me.userId });
      // The workflow grant of a delegated task ends with it: answer even if the caller can no longer read the document.
      return this.detail(trx, await this.row(trx, id), me);
    });
  }

  // ---- delegate and bulk (T13.03) ----

  /**
   * Hands an open task to another user. Allowed for an assignee (or escalation target; not while someone else holds the claim) and
   * for `admin.workflows`. The target must be an active user of the workspace other than the current user assignee; they get the
   * task, a notification and a read grant on the document until it closes. 400 for an unknown user, 422 `DELEGATE_NOT_ELIGIBLE` otherwise.
   * Answers with the Task only: the caller may lose access to the document with the grant.
   */
  async delegate(id: string, ifMatch: string | undefined, input: DelegateTaskRequest): Promise<TaskResult<Task>> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await this.visible(trx, id, me);
      const task = (await this.engine.loadTask(trx, id, true))!;
      if (ifMatch !== undefined) checkIfMatch(ifMatch, task.row_version, 'task');
      this.requireOpen(task);
      const admin = this.authz.hasPermission(me, 'admin.workflows');
      if (!isEligible(task, me) && !admin) throw new AppError('TASK_NOT_ELIGIBLE');
      if (!admin && task.claimed_by && task.claimed_by !== me.userId) throw new AppError('TASK_CLAIMED', 'The task is claimed by someone else', { claimedBy: task.claimed_by });
      const target = await trx.selectFrom('user').select(['id', 'status']).where('id', '=', input.toUserId).executeTakeFirst();
      if (!target) throw new AppError('VALIDATION_FAILED', 'Unknown user', { errors: [{ path: 'toUserId', message: 'Unknown user' }] });
      if (target.status !== 'active') throw new AppError('DELEGATE_NOT_ELIGIBLE', 'The user is disabled');
      if (task.assignee_type === 'user' && task.assignee_id === target.id && task.claimed_by === null) throw new AppError('DELEGATE_NOT_ELIGIBLE', 'The task is already assigned to this user');
      const comment = input.comment?.trim() ? input.comment.trim() : null;
      await this.engine.delegateTask(trx, task, target.id, { id: me.userId }, comment, me.displayName);
      const row = await this.row(trx, id);
      const [dto] = await this.views.tasks(trx, [row], me);
      return { item: dto!, etag: row.row_version };
    });
  }

  /**
   * Completes several tasks with one outcome. Each task runs in its own transaction, so one failure does not undo the others:
   * the response is always 200 with one result per requested id (`completed`, or `failed` with the problem code).
   */
  async bulkComplete(input: BulkCompleteTasksRequest): Promise<BulkCompleteTasksResponse> {
    const results: BulkCompleteTasksResponse['results'] = [];
    const seen = new Set<string>();
    for (const taskId of input.taskIds) {
      if (seen.has(taskId)) {
        results.push({ taskId, status: 'failed', code: 'VALIDATION_FAILED', message: 'Duplicate task id' });
        continue;
      }
      seen.add(taskId);
      try {
        await this.complete(taskId, undefined, { outcome: input.outcome, ...(input.comment !== undefined ? { comment: input.comment } : {}) });
        results.push({ taskId, status: 'completed', code: null, message: null });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        results.push({ taskId, status: 'failed', code: e.code, message: e.detail ?? e.code });
      }
    }
    const completed = results.filter((r) => r.status === 'completed').length;
    return { results, completed, failed: results.length - completed };
  }

  private async row(trx: Tx, id: string): Promise<TaskFullRow> {
    return (await taskQuery(trx).select(TASK_FIELDS).where('t.id', '=', id).executeTakeFirstOrThrow()) as TaskFullRow;
  }

  // ---- comments ----

  async addComment(id: string, input: AddTaskCommentRequest): Promise<TaskComment> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const row = await this.visible(trx, id, me);
      const commentId = newId();
      await trx
        .insertInto('workflow_task_comment')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id: commentId, task_id: id, instance_id: row.instance_id, document_id: row.document_id, author_id: me.userId, body: input.body })
        .execute();
      const r = await trx.selectFrom('workflow_task_comment').select(['id', 'body', 'created_at']).where('id', '=', commentId).executeTakeFirstOrThrow();
      const task = (await this.engine.loadTask(trx, id))!;
      await this.outbox.emit(trx, TaskCommented, { aggregateId: id, documentId: row.document_id, payload: taskPayload(task) });
      await this.audit.record(trx, { action: 'task.commented', resourceType: 'workflow_task', resourceId: id, documentId: row.document_id, details: { title: row.title } });
      return { id: r.id, author: { id: me.userId, displayName: me.displayName }, body: r.body, createdAt: r.created_at.toISOString() };
    });
  }

  // ---- internals ----

  private requireOpen(t: TaskRow): void {
    if (t.status !== 'open') throw new AppError('TASK_CLOSED', 'The task is already completed or cancelled');
  }

  /** The task with its instance and document, or 404 (missing, other workspace, document not readable). */
  private async visible(trx: Tx, id: string, me: Principal): Promise<TaskFullRow> {
    const row = (await taskQuery(trx)
      .select([...TASK_FIELDS, 'd.acl_id as acl_id'])
      .where('t.id', '=', id)
      .executeTakeFirst()) as (TaskFullRow & { acl_id: string }) | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'Task not found');
    const ps = this.authz.principalSetOf(me);
    let mask = await this.authz.maskForAcl(trx, row.acl_id, ps);
    if ((mask & WORKFLOW_GRANT_RIGHTS) !== WORKFLOW_GRANT_RIGHTS) mask |= await grantMask(trx, row.document_id, ps);
    if ((mask & Rights.READ_META) === 0) throw new AppError('NOT_FOUND', 'Task not found');
    return row;
  }

  /** READ_META through the ACL or a workflow grant, without the denial audit of the access loader. */
  private async canRead(trx: Tx, documentId: string, me: Principal): Promise<boolean> {
    // eslint-disable-next-line no-restricted-syntax -- read-only: the document's ACL id for the visibility check, without the access loader's denial audit (T13.03)
    const d = await trx.selectFrom('document').select('acl_id').where('id', '=', documentId).executeTakeFirst();
    if (!d) return false;
    const ps = this.authz.principalSetOf(me);
    return (((await this.authz.maskForAcl(trx, d.acl_id, ps)) | (await grantMask(trx, documentId, ps))) & Rights.READ_META) !== 0;
  }

  /** Name and status only, for a caller who just lost access (their grant ended with the task): nothing else is disclosed. */
  private async bareDocument(trx: Tx, documentId: string): Promise<{ document: { name: string; status: string; templateId: null }; version: null }> {
    // eslint-disable-next-line no-restricted-syntax -- read-only: name and status for a caller whose grant just ended (T13.03)
    const d = await trx.selectFrom('document').select(['name', 'status']).where('id', '=', documentId).executeTakeFirstOrThrow();
    return { document: { name: d.name, status: d.status, templateId: null }, version: null };
  }

  private async detail(trx: Tx, row: TaskFullRow, me: Principal): Promise<TaskResult<TaskDetail>> {
    const defs = await this.views.definitions(trx, [row.def_id]);
    const [task] = await this.views.tasks(trx, [row], me, defs);
    const siblingRows = (await taskQuery(trx)
      .select(TASK_FIELDS)
      .where('t.instance_id', '=', row.instance_id)
      .where('t.step_key', '=', row.step_key)
      .where('t.id', '<>', row.id)
      .orderBy('t.created_at')
      .orderBy('t.id')
      .execute()) as TaskFullRow[];
    const siblings = await this.views.tasks(trx, siblingRows, me, defs);
    const inst = await trx.selectFrom('workflow_instance').select('status').where('id', '=', row.instance_id).executeTakeFirstOrThrow();
    const history = (await this.views.history(trx, [row.instance_id], defs, new Map([[row.instance_id, row.def_id]]))).get(row.instance_id) ?? [];
    const commentRows = await trx.selectFrom('workflow_task_comment').select(['id', 'author_id', 'body', 'created_at']).where('task_id', '=', row.id).orderBy('created_at').orderBy('id').limit(500).execute();
    const authors = await this.users.summaries(trx, commentRows.map((c) => c.author_id));
    const readable = await this.canRead(trx, row.document_id, me);
    const doc = readable ? await this.access.loadIn(trx, row.document_id, 'readMeta') : await this.bareDocument(trx, row.document_id);
    const tpl = doc.document.templateId ? await trx.selectFrom('template').select('name').where('id', '=', doc.document.templateId).executeTakeFirst() : undefined;
    const fields = doc.document.templateId ? await loadFields(trx, doc.document.templateId) : [];
    const values = await readValues(trx, row.document_id, fields);
    const detail: TaskDetail = {
      ...task!,
      document: {
        id: row.document_id,
        name: doc.document.name,
        status: doc.document.status,
        mimeType: doc.version?.mime ?? null,
        versionNo: doc.version?.versionNo ?? null,
        templateName: tpl?.name ?? null,
        fields: values,
      },
      siblings,
      history,
      comments: commentRows.map((c) => ({ id: c.id, author: { id: c.author_id, displayName: authors.get(c.author_id)?.displayName ?? null }, body: c.body, createdAt: c.created_at.toISOString() })),
      instanceStatus: inst.status as TaskDetail['instanceStatus'],
    };
    return { item: detail, etag: row.row_version };
  }
}
