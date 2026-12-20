import { Injectable, type OnModuleInit } from '@nestjs/common';
import { newId } from '@dms/contracts';
import {
  TaskCancelled,
  TaskClaimed,
  TaskCompleted,
  TaskCreated,
  TaskDelegated,
  TaskReleased,
  WorkflowCancelled,
  WorkflowCompleted,
  WorkflowConnectorReplied,
  WorkflowConnectorRequested,
  WorkflowStarted,
} from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import {
  INITIAL_STATE,
  WorkflowDefinitionSchema,
  WorkflowError,
  durationMs,
  logicData,
  step,
  triggerMatches,
  type InstanceState,
  type WorkflowDefinition,
  type WorkflowEffect,
  type WorkflowEvent,
} from '@dms/domain/workflow';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { loadFields, readValues } from '../metadata/field-values.js';
import { Clock } from '../platform/clock.js';
import { AppError } from '../platform/errors.js';
import { OutboxService } from '../platform/outbox.service.js';
import { grantForTask, revokeForTask } from '../repository/acl-grants.js';
import { DocumentFiledHooks } from '../repository/filed-hooks.js';
import { DocumentLifecycleService } from '../repository/lifecycle.service.js';
import { WorkflowNotifier } from './workflow-notifier.js';

export type WorkflowActor = AuditActor;
const SYSTEM: WorkflowActor = { type: 'system', id: null };

export interface DefRow {
  id: string;
  key: string;
  version: number;
  name: string;
  definition: unknown;
}

export interface InstanceRow {
  id: string;
  def_id: string;
  def_key: string;
  def_version: number;
  def_name: string;
  document_id: string;
  run_no: number;
  status: 'running' | 'awaiting_external' | 'completed' | 'cancelled';
  state: unknown;
  start_mode: 'auto' | 'manual';
  started_by: string | null;
  external: { connector: string; requestId: string; requestedAt: string; stepKey: string } | null;
}

export interface TaskRow {
  id: string;
  instance_id: string;
  document_id: string;
  task_key: string;
  step_key: string;
  title: string;
  assignee_type: 'user' | 'group' | 'role';
  assignee_id: string;
  status: 'open' | 'completed' | 'cancelled';
  claimed_by: string | null;
  row_version: number;
  due_at: Date | null;
  escalated_to_type: 'user' | 'group' | 'role' | null;
  escalated_to_id: string | null;
}

export const TASK_COLUMNS = [
  'id',
  'instance_id',
  'document_id',
  'task_key',
  'step_key',
  'title',
  'assignee_type',
  'assignee_id',
  'status',
  'claimed_by',
  'row_version',
  'due_at',
  'escalated_to_type',
  'escalated_to_id',
] as const;
const INSTANCE_COLUMNS = ['id', 'def_id', 'def_key', 'def_version', 'def_name', 'document_id', 'run_no', 'status', 'state', 'start_mode', 'started_by', 'external'] as const;

export interface DocumentContext {
  name: string;
  status: string;
  templateId: string | null;
  templateKey: string | null;
  /** What JSONLogic conditions and title placeholders see. */
  data: Record<string, unknown>;
}

/** Money values count as their amount in conditions (`amount > 1000`). */
function flatten(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v) && 'amount' in v) return (v as { amount: unknown }).amount;
  if (Array.isArray(v)) return v.map(flatten);
  return v;
}

/** Maps the pure engine's errors onto problem codes. */
export function toAppError(e: unknown): unknown {
  if (!(e instanceof WorkflowError)) return e;
  switch (e.code) {
    case 'COMMENT_REQUIRED':
      return new AppError('COMMENT_REQUIRED', e.message);
    case 'ASSIGNEE_UNRESOLVED':
      return new AppError('WORKFLOW_ASSIGNEE_UNRESOLVED', e.message);
    case 'INSTANCE_NOT_RUNNING':
    case 'TASK_NOT_OPEN':
      return new AppError('TASK_CLOSED', e.message);
    case 'OUTCOME_NOT_ALLOWED':
    case 'UNKNOWN_TASK':
      return new AppError('VALIDATION_FAILED', e.message, { errors: [{ path: 'outcome', message: e.message }] });
    default:
      return new AppError('WORKFLOW_NOT_STARTABLE', e.message);
  }
}

export function parseStoredDefinition(json: unknown): WorkflowDefinition {
  return WorkflowDefinitionSchema.parse(json);
}

/**
 * The workflow runtime (T12.03, D-24): applies the pure engine's effects in the caller's transaction (tasks, instance
 * state, history, document lifecycle, audit rows and outbox events commit together). It has no request context, so the
 * pipeline's auto-start (system actor) and the API (user actor) share it.
 */
@Injectable()
export class WorkflowEngine implements OnModuleInit {
  constructor(
    private readonly lifecycle: DocumentLifecycleService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly hooks: DocumentFiledHooks,
    private readonly clock: Clock,
    private readonly notifier: WorkflowNotifier,
  ) {}

  onModuleInit(): void {
    this.hooks.register((trx, documentId) => this.autoStart(trx, documentId));
  }

  // ---- context ----

  async documentContext(trx: Tx, documentId: string): Promise<DocumentContext> {
    // eslint-disable-next-line no-restricted-syntax -- read-only context lookup for title placeholders and trigger matching (T12.03)
    const d = await trx
      .selectFrom('document as d')
      .leftJoin('template as t', 't.id', 'd.template_id')
      .select(['d.name', 'd.status', 'd.template_id', 't.key as template_key'])
      .where('d.id', '=', documentId)
      .executeTakeFirst();
    if (!d) throw new AppError('NOT_FOUND', 'Document not found');
    const fields = d.template_id ? await loadFields(trx, d.template_id) : [];
    const values = await readValues(trx, documentId, fields);
    const flat = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, flatten(v)]));
    return {
      name: d.name,
      status: d.status,
      templateId: d.template_id,
      templateKey: d.template_key,
      data: logicData(flat, { id: documentId, name: d.name, status: d.status, template: d.template_key }),
    };
  }

  // ---- start ----

  /** `document.filed` hook: the first enabled definition whose trigger matches takes the document. True when started. */
  async autoStart(trx: Tx, documentId: string): Promise<boolean> {
    const defs = await trx
      .selectFrom('workflow_def')
      .select(['id', 'key', 'version', 'name', 'definition'])
      .where('enabled', '=', true)
      .where(sql<boolean>`jsonb_exists(definition::jsonb, 'trigger')`)
      .orderBy('key')
      .execute();
    if (!defs.length) return false;
    const ctx = await this.documentContext(trx, documentId);
    for (const row of defs) {
      let def: WorkflowDefinition;
      try {
        def = parseStoredDefinition(row.definition);
        if (!triggerMatches(def, ctx.templateKey, ctx.data)) continue;
      } catch {
        continue;
      }
      try {
        await this.start(trx, row, documentId, SYSTEM, 'auto');
        return true;
      } catch (e) {
        if (!(e instanceof AppError) && !(e instanceof WorkflowError)) throw e;
        // The document must still be filed: record why the workflow did not start and let it become active.
        await this.audit.record(trx, {
          action: 'workflow.start_failed',
          resourceType: 'document',
          resourceId: documentId,
          documentId,
          details: { definition: row.key, version: row.version, reason: (e as Error).message },
          actor: SYSTEM,
        });
        return false;
      }
    }
    return false;
  }

  /** Starts `row` on a document. Everything that can fail on its inputs is checked before the first write. */
  async start(trx: Tx, row: DefRow, documentId: string, actor: WorkflowActor, mode: 'auto' | 'manual'): Promise<string> {
    // eslint-disable-next-line no-restricted-syntax -- row lock serialises starts on one document; lifecycle writes still go through DocumentLifecycleService (T12.03)
    const doc = await trx.selectFrom('document').select(['status']).where('id', '=', documentId).where('deleted_at', 'is', null).forUpdate().executeTakeFirst();
    if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
    const running = await trx.selectFrom('workflow_instance').select('id').where('document_id', '=', documentId).where('status', 'in', ['running', 'awaiting_external']).executeTakeFirst();
    if (running) throw new AppError('WORKFLOW_RUNNING', 'A workflow is already running on this document', { instanceId: running.id });
    const allowed = mode === 'auto' ? ['filed'] : ['filed', 'active'];
    if (!allowed.includes(doc.status)) throw new AppError('WORKFLOW_NOT_STARTABLE', `A workflow cannot start on a document that is ${doc.status}`, { documentStatus: doc.status });
    const def = parseStoredDefinition(row.definition);
    const ctx = await this.documentContext(trx, documentId);
    let result;
    try {
      result = step(def, INITIAL_STATE, { type: 'start', data: ctx.data });
    } catch (e) {
      throw toAppError(e);
    }
    await this.checkAssignees(trx, result.effects);
    const last = await trx.selectFrom('workflow_instance').select(sql<number>`coalesce(max(run_no), 0)::int`.as('n')).where('document_id', '=', documentId).executeTakeFirstOrThrow();
    const id = newId();
    await trx
      .insertInto('workflow_instance')
      .values({
        tenant_id: sql<string>`app_current_tenant()`,
        id,
        def_id: row.id,
        def_key: row.key,
        def_version: row.version,
        def_name: row.name,
        document_id: documentId,
        run_no: last.n + 1,
        status: 'running',
        state: JSON.stringify(result.state),
        start_mode: mode,
        started_by: actor.id,
      })
      .execute();
    const inst: InstanceRow = { id, def_id: row.id, def_key: row.key, def_version: row.version, def_name: row.name, document_id: documentId, run_no: last.n + 1, status: 'running', state: result.state, start_mode: mode, started_by: actor.id, external: null };
    await this.event(trx, inst, 'started', { actorId: actor.id, data: { definition: row.key, version: row.version, mode } });
    await this.lifecycle.transition(trx, documentId, 'in_workflow', { actor, details: { workflowInstanceId: id, definition: row.key } });
    await this.apply(trx, inst, def, result.effects, actor, ctx);
    await this.outbox.emit(trx, WorkflowStarted, {
      aggregateId: id,
      documentId,
      payload: { instanceId: id, documentId, defKey: row.key, defVersion: row.version, runNo: inst.run_no, mode },
      actor: { type: actor.type === 'user' ? 'user' : 'system', id: actor.id },
    });
    await this.audit.record(trx, {
      action: 'workflow.started',
      resourceType: 'workflow_instance',
      resourceId: id,
      documentId,
      details: { definition: row.key, version: row.version, runNo: inst.run_no, mode },
      actor,
    });
    return id;
  }

  // ---- task transitions ----

  async loadTask(trx: Tx, taskId: string, forUpdate = false): Promise<TaskRow | undefined> {
    let q = trx.selectFrom('workflow_task').select(TASK_COLUMNS).where('id', '=', taskId);
    if (forUpdate) q = q.forUpdate();
    return (await q.executeTakeFirst()) as TaskRow | undefined;
  }

  async loadInstance(trx: Tx, id: string, forUpdate = false): Promise<InstanceRow | undefined> {
    let q = trx.selectFrom('workflow_instance').select(INSTANCE_COLUMNS).where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return (await q.executeTakeFirst()) as InstanceRow | undefined;
  }

  async loadDefinition(trx: Tx, defId: string): Promise<WorkflowDefinition> {
    const r = await trx.selectFrom('workflow_def').select('definition').where('id', '=', defId).executeTakeFirstOrThrow();
    return parseStoredDefinition(r.definition);
  }

  /** Completes an open task (the caller checked who may) and advances the instance. */
  async completeTask(trx: Tx, task: TaskRow, outcome: string, comment: string | null, actor: WorkflowActor): Promise<void> {
    const inst = await this.loadInstance(trx, task.instance_id, true);
    if (!inst || (inst.status !== 'running') || task.status !== 'open') throw new AppError('TASK_CLOSED', 'The task is already completed or cancelled');
    const def = await this.loadDefinition(trx, inst.def_id);
    const ctx = await this.documentContext(trx, task.document_id);
    const ev: WorkflowEvent = { type: 'complete', taskKey: task.task_key, outcome, comment, data: ctx.data };
    let result;
    try {
      result = step(def, inst.state as InstanceState, ev);
    } catch (e) {
      throw toAppError(e);
    }
    await this.checkAssignees(trx, result.effects);
    const done = await trx
      .updateTable('workflow_task')
      .set({ status: 'completed', outcome, comment, completed_by: actor.id, completed_at: sql<Date>`now()`, row_version: sql<number>`row_version + 1` })
      .where('id', '=', task.id)
      .returning('row_version')
      .executeTakeFirstOrThrow();
    await revokeForTask(trx, task.id);
    await this.event(trx, inst, 'task_completed', { taskId: task.id, stepKey: task.step_key, actorId: actor.id, outcome, comment });
    await trx.updateTable('workflow_instance').set({ state: JSON.stringify(result.state), row_version: sql<number>`row_version + 1` }).where('id', '=', inst.id).execute();
    await this.outbox.emit(trx, TaskCompleted, {
      aggregateId: task.id,
      documentId: task.document_id,
      payload: { ...taskPayload({ ...task, status: 'completed' }), outcome },
      actor: { type: actor.type === 'user' ? 'user' : 'system', id: actor.id },
    });
    await this.audit.record(trx, {
      action: 'task.completed',
      resourceType: 'workflow_task',
      resourceId: task.id,
      documentId: task.document_id,
      details: { title: task.title, outcome, ...(comment ? { comment } : {}), instanceId: inst.id, rowVersion: done.row_version },
      actor,
    });
    await this.apply(trx, inst, def, result.effects, actor, ctx);
  }

  async claimTask(trx: Tx, task: TaskRow, userId: string, claim: boolean): Promise<number> {
    const r = await trx
      .updateTable('workflow_task')
      .set({ claimed_by: claim ? userId : null, claimed_at: claim ? sql<Date>`now()` : null, row_version: sql<number>`row_version + 1` })
      .where('id', '=', task.id)
      .returning('row_version')
      .executeTakeFirstOrThrow();
    const inst = (await this.loadInstance(trx, task.instance_id))!;
    const next = { ...task, claimed_by: claim ? userId : null };
    if (claim) await grantForTask(trx, task.document_id, task.id, { type: 'user', id: userId });
    else await revokeForTask(trx, task.id, { type: 'user', id: userId });
    await this.event(trx, inst, claim ? 'task_claimed' : 'task_released', { taskId: task.id, stepKey: task.step_key, actorId: userId });
    await this.outbox.emit(trx, claim ? TaskClaimed : TaskReleased, { aggregateId: task.id, documentId: task.document_id, payload: taskPayload(next), actor: { type: 'user', id: userId } });
    await this.audit.record(trx, {
      action: claim ? 'task.claimed' : 'task.released',
      resourceType: 'workflow_task',
      resourceId: task.id,
      documentId: task.document_id,
      details: { title: task.title },
    });
    return r.row_version;
  }

  /** Hands an open task to a user (T13.03): claim cleared, grants follow the task, the new assignee is notified. The caller checked who may. */
  async delegateTask(trx: Tx, task: TaskRow, toUserId: string, actor: { id: string }, comment: string | null, byName: string | null): Promise<number> {
    const prev = { type: task.assignee_type, id: task.assignee_id };
    const r = await trx
      .updateTable('workflow_task')
      .set({ assignee_type: 'user', assignee_id: toUserId, claimed_by: null, claimed_at: null, delegated_from: actor.id, row_version: sql<number>`row_version + 1` })
      .where('id', '=', task.id)
      .returning('row_version')
      .executeTakeFirstOrThrow();
    if (prev.type === 'user') await revokeForTask(trx, task.id, { type: 'user', id: prev.id });
    if (task.claimed_by) await revokeForTask(trx, task.id, { type: 'user', id: task.claimed_by });
    await grantForTask(trx, task.document_id, task.id, { type: 'user', id: toUserId });
    const inst = (await this.loadInstance(trx, task.instance_id))!;
    await this.event(trx, inst, 'task_delegated', { taskId: task.id, stepKey: task.step_key, actorId: actor.id, comment, data: { from: prev, to: toUserId } });
    await this.outbox.emit(trx, TaskDelegated, {
      aggregateId: task.id,
      documentId: task.document_id,
      payload: {
        ...taskPayload({ ...task, assignee_type: 'user', assignee_id: toUserId, claimed_by: null }),
        delegatedBy: actor.id,
        previousAssigneeType: prev.type,
        previousAssigneeId: prev.id,
      },
      actor: { type: 'user', id: actor.id },
    });
    await this.audit.record(trx, {
      action: 'task.delegated',
      resourceType: 'workflow_task',
      resourceId: task.id,
      documentId: task.document_id,
      details: { title: task.title, to: toUserId, from: prev, ...(comment ? { comment } : {}) },
    });
    await this.notifier.delegated(trx, { id: task.id, document_id: task.document_id, title: task.title }, toUserId, byName, comment);
    return r.row_version;
  }

  /** Cancels a running instance: open tasks are cancelled, the document goes back to `filed`. */
  async cancel(trx: Tx, instanceId: string, actor: WorkflowActor, reason: string | null): Promise<void> {
    const inst = await this.loadInstance(trx, instanceId, true);
    if (!inst) throw new AppError('NOT_FOUND', 'Workflow not found');
    if (inst.status !== 'running' && inst.status !== 'awaiting_external') throw new AppError('CONFLICT', 'The workflow is not running');
    const def = await this.loadDefinition(trx, inst.def_id);
    const ctx = await this.documentContext(trx, inst.document_id);
    const r = step(def, inst.state as InstanceState, { type: 'cancel' });
    await trx.updateTable('workflow_instance').set({ state: JSON.stringify(r.state), row_version: sql<number>`row_version + 1` }).where('id', '=', inst.id).execute();
    await this.apply(trx, inst, def, r.effects, actor, ctx, reason);
  }

  // ---- effects ----

  private async checkAssignees(trx: Tx, effects: readonly WorkflowEffect[]): Promise<void> {
    for (const e of effects) {
      if (e.type !== 'createTask') continue;
      const { type, id } = e.assignee;
      const table = type === 'user' ? 'user' : type === 'group' ? 'group' : 'role';
      const row = await trx.selectFrom(table).select('id').where('id', '=', id).executeTakeFirst();
      if (!row) throw new AppError('WORKFLOW_ASSIGNEE_UNRESOLVED', `The ${type} assigned to "${e.title}" does not exist`, { assigneeType: type, assigneeId: id });
      if (type === 'user') {
        const u = await trx.selectFrom('user').select('status').where('id', '=', id).executeTakeFirstOrThrow();
        if (u.status !== 'active') throw new AppError('WORKFLOW_ASSIGNEE_UNRESOLVED', `The user assigned to "${e.title}" is disabled`, { assigneeType: type, assigneeId: id });
      }
    }
  }

  private async apply(trx: Tx, inst: InstanceRow, def: WorkflowDefinition, effects: readonly WorkflowEffect[], actor: WorkflowActor, ctx: DocumentContext, reason: string | null = null): Promise<void> {
    const sysActor = { type: actor.type === 'user' ? ('user' as const) : ('system' as const), id: actor.id };
    for (const e of effects) {
      if (e.type === 'createTask') {
        const id = newId();
        const now = await this.clock.now(trx);
        const dueAt = e.dueIn ? new Date(now.getTime() + durationMs(e.dueIn)) : null;
        const remindAt = dueAt && e.remindBefore ? new Date(dueAt.getTime() - durationMs(e.remindBefore)) : null;
        const escalateAt = dueAt && e.escalation ? new Date(dueAt.getTime() + (e.escalation.after ? durationMs(e.escalation.after) : 0)) : null;
        await trx
          .insertInto('workflow_task')
          .values({
            tenant_id: sql<string>`app_current_tenant()`,
            id,
            instance_id: inst.id,
            document_id: inst.document_id,
            task_key: e.taskKey,
            step_key: e.stepKey,
            title: e.title,
            assignee_type: e.assignee.type,
            assignee_id: e.assignee.id,
            due_at: dueAt,
            remind_at: remindAt,
            escalate_at: escalateAt,
            escalation: e.escalation ? JSON.stringify({ action: e.escalation.action, to: e.escalation.to ?? null }) : null,
          })
          .execute();
        await this.event(trx, inst, 'task_created', { taskId: id, stepKey: e.stepKey, data: { title: e.title, assignee: e.assignee, dueAt: dueAt?.toISOString() ?? null } });
        await this.outbox.emit(trx, TaskCreated, {
          aggregateId: id,
          documentId: inst.document_id,
          payload: { taskId: id, instanceId: inst.id, documentId: inst.document_id, assigneeType: e.assignee.type, assigneeId: e.assignee.id, claimedBy: null, status: 'open', dueAt: dueAt?.toISOString() ?? null },
          actor: sysActor,
        });
        if (e.assignee.type === 'user') await grantForTask(trx, inst.document_id, id, e.assignee);
        await this.notifier.assigned(trx, { id, document_id: inst.document_id, title: e.title }, e.assignee, actor.id);
      } else if (e.type === 'callConnector') {
        const requestId = newId();
        const requestedAt = new Date().toISOString();
        await trx
          .updateTable('workflow_instance')
          .set({ status: 'awaiting_external', external: JSON.stringify({ connector: e.connector, requestId, requestedAt, stepKey: e.stepKey }), row_version: sql<number>`row_version + 1` })
          .where('id', '=', inst.id)
          .execute();
        await this.event(trx, inst, 'external_requested', { stepKey: e.stepKey, data: { connector: e.connector, requestId } });
        await this.outbox.emit(trx, WorkflowConnectorRequested, {
          aggregateId: inst.id,
          documentId: inst.document_id,
          payload: { instanceId: inst.id, documentId: inst.document_id, defKey: inst.def_key, defVersion: inst.def_version, runNo: inst.run_no, requestId, connector: e.connector, stepKey: e.stepKey, request: e.request },
          actor: sysActor,
        });
        await this.audit.record(trx, { action: 'workflow.connector_requested', resourceType: 'workflow_instance', resourceId: inst.id, documentId: inst.document_id, details: { connector: e.connector, requestId, stepKey: e.stepKey }, actor });
      } else if (e.type === 'cancelTask') {
        const t = await trx
          .updateTable('workflow_task')
          .set({ status: 'cancelled', row_version: sql<number>`row_version + 1` })
          .where('instance_id', '=', inst.id)
          .where('task_key', '=', e.taskKey)
          .where('status', '=', 'open')
          .returning(TASK_COLUMNS)
          .executeTakeFirst();
        if (!t) continue;
        await revokeForTask(trx, t.id);
        await this.event(trx, inst, 'task_cancelled', { taskId: t.id, stepKey: t.step_key });
        await this.outbox.emit(trx, TaskCancelled, { aggregateId: t.id, documentId: inst.document_id, payload: taskPayload(t as TaskRow), actor: sysActor });
      } else {
        const cancelled = e.result === 'cancelled';
        await trx
          .updateTable('workflow_instance')
          .set({
            status: cancelled ? 'cancelled' : 'completed',
            result: cancelled ? null : e.result,
            ended_at: sql<Date>`now()`,
            ended_by: actor.id,
            external: null,
            row_version: sql<number>`row_version + 1`,
          })
          .where('id', '=', inst.id)
          .execute();
        await this.event(trx, inst, cancelled ? 'cancelled' : 'completed', { actorId: actor.id, comment: reason, ...(cancelled ? {} : { outcome: e.result }) });
        await this.lifecycle.transition(trx, inst.document_id, e.lifecycle, { actor, details: { workflowInstanceId: inst.id, result: cancelled ? 'cancelled' : e.result } });
        const payload = { instanceId: inst.id, documentId: inst.document_id, defKey: inst.def_key, defVersion: inst.def_version, runNo: inst.run_no };
        if (e.result === 'cancelled') await this.outbox.emit(trx, WorkflowCancelled, { aggregateId: inst.id, documentId: inst.document_id, payload, actor: sysActor });
        else {
          await this.outbox.emit(trx, WorkflowCompleted, { aggregateId: inst.id, documentId: inst.document_id, payload: { ...payload, result: e.result }, actor: sysActor });
          await this.notifier.workflowDone(trx, inst.started_by, inst.document_id, inst.def_name, ctx.name, e.result);
        }
        await this.audit.record(trx, {
          action: cancelled ? 'workflow.cancelled' : 'workflow.completed',
          resourceType: 'workflow_instance',
          resourceId: inst.id,
          documentId: inst.document_id,
          details: { definition: inst.def_key, version: inst.def_version, runNo: inst.run_no, result: cancelled ? 'cancelled' : e.result, ...(reason ? { reason } : {}) },
          actor,
        });
      }
    }
    void def;
  }

  /** Reply of an external system (T13.04): resumes an `awaiting_external` instance. */
  async externalReply(trx: Tx, instanceId: string, reply: { result: 'ok' | 'error'; requestId?: string | undefined; data?: Record<string, unknown> | undefined }, actor: WorkflowActor): Promise<void> {
    const inst = await this.loadInstance(trx, instanceId, true);
    if (!inst) throw new AppError('NOT_FOUND', 'Workflow not found');
    if (inst.status !== 'awaiting_external' || !inst.external) throw new AppError('WORKFLOW_NOT_AWAITING');
    if (reply.requestId && reply.requestId !== inst.external.requestId) throw new AppError('WORKFLOW_NOT_AWAITING', 'The reply answers an older request', { expected: inst.external.requestId });
    const def = await this.loadDefinition(trx, inst.def_id);
    const ctx = await this.documentContext(trx, inst.document_id);
    let r;
    try {
      r = step(def, inst.state as InstanceState, { type: 'externalReply', result: reply.result, data: ctx.data });
    } catch (e) {
      if (e instanceof WorkflowError && e.code === 'NO_TRANSITION') throw new AppError('VALIDATION_FAILED', e.message, { errors: [{ path: 'result', message: e.message }] });
      throw toAppError(e);
    }
    await this.checkAssignees(trx, r.effects);
    await trx
      .updateTable('workflow_instance')
      .set({ status: 'running', external: null, state: JSON.stringify(r.state), row_version: sql<number>`row_version + 1` })
      .where('id', '=', inst.id)
      .execute();
    await this.event(trx, inst, 'external_replied', { stepKey: inst.external.stepKey, actorId: actor.id, outcome: reply.result, data: { connector: inst.external.connector, requestId: inst.external.requestId, ...(reply.data ? { reply: reply.data } : {}) } });
    await this.outbox.emit(trx, WorkflowConnectorReplied, {
      aggregateId: inst.id,
      documentId: inst.document_id,
      payload: { instanceId: inst.id, documentId: inst.document_id, defKey: inst.def_key, defVersion: inst.def_version, runNo: inst.run_no, requestId: inst.external.requestId, connector: inst.external.connector, result: reply.result },
      actor: { type: actor.type === 'user' ? 'user' : 'system', id: actor.id },
    });
    await this.audit.record(trx, { action: 'workflow.connector_replied', resourceType: 'workflow_instance', resourceId: inst.id, documentId: inst.document_id, details: { connector: inst.external.connector, result: reply.result }, actor });
    await this.apply(trx, inst, def, r.effects, actor, ctx);
  }

  async event(
    trx: Tx,
    inst: Pick<InstanceRow, 'id' | 'document_id'>,
    kind: string,
    f: { taskId?: string; stepKey?: string; actorId?: string | null; outcome?: string; comment?: string | null; data?: unknown },
  ): Promise<void> {
    const n = await trx.selectFrom('workflow_event').select(sql<number>`coalesce(max(seq), 0)::int`.as('n')).where('instance_id', '=', inst.id).executeTakeFirstOrThrow();
    await trx
      .insertInto('workflow_event')
      .values({
        tenant_id: sql<string>`app_current_tenant()`,
        id: newId(),
        instance_id: inst.id,
        document_id: inst.document_id,
        seq: n.n + 1,
        kind,
        task_id: f.taskId ?? null,
        step_key: f.stepKey ?? null,
        actor_id: f.actorId ?? null,
        outcome: f.outcome ?? null,
        comment: f.comment ?? null,
        data: f.data === undefined ? null : JSON.stringify(f.data),
      })
      .execute();
  }
}

export function taskPayload(t: TaskRow) {
  return {
    taskId: t.id,
    instanceId: t.instance_id,
    documentId: t.document_id,
    assigneeType: t.assignee_type,
    assigneeId: t.assignee_id,
    claimedBy: t.claimed_by,
    status: t.status,
  };
}
