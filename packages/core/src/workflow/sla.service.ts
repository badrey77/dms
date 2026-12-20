import { Injectable } from '@nestjs/common';
import type { SlaEvaluation } from '@dms/contracts';
import { TaskEscalated, TaskOverdue, TaskReminded } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../platform/clock.js';
import { OutboxService } from '../platform/outbox.service.js';
import { grantForTask, revokeForTask } from '../repository/acl-grants.js';
import { TASK_COLUMNS, WorkflowEngine, taskPayload, type TaskRow } from './workflow-engine.service.js';
import { WorkflowNotifier, type Recipient } from './workflow-notifier.js';

interface SlaRow extends TaskRow {
  remind_at: Date | null;
  escalate_at: Date | null;
  escalation: { action: 'remind' | 'reassign' | 'escalate'; to: Recipient | null } | null;
  reminded_at: Date | null;
  overdue_at: Date | null;
  escalated_at: Date | null;
}

const SYSTEM = { type: 'system' as const, id: null };

/**
 * SLA evaluation (T13.01): given the Clock's "now", open tasks past their reminder point, due date or escalation point get the
 * matching action once. Each action stamps its own column (`reminded_at`, `overdue_at`, `escalated_at`), so running the job again,
 * or late, never repeats it; a task that is already overdue when the job first sees it skips the reminder. Rows are locked with
 * SKIP LOCKED, so concurrent workers split the work. Runs in the caller's tenant transaction.
 */
@Injectable()
export class SlaService {
  constructor(
    private readonly clock: Clock,
    private readonly engine: WorkflowEngine,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly notifier: WorkflowNotifier,
  ) {}

  async evaluate(trx: Tx, limit = 500): Promise<SlaEvaluation> {
    const now = await this.clock.now(trx);
    const rows = (await trx
      .selectFrom('workflow_task')
      .select([...TASK_COLUMNS, 'remind_at', 'escalate_at', 'escalation', 'reminded_at', 'overdue_at', 'escalated_at'])
      .where('status', '=', 'open')
      .where('due_at', 'is not', null)
      .where((eb) =>
        eb.or([
          eb.and([eb('remind_at', '<=', now), eb('reminded_at', 'is', null), eb('due_at', '>', now)]),
          eb.and([eb('due_at', '<=', now), eb('overdue_at', 'is', null)]),
          eb.and([eb('escalate_at', '<=', now), eb('escalated_at', 'is', null)]),
        ]),
      )
      .orderBy('due_at')
      .orderBy('id')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute()) as unknown as SlaRow[];
    const out: SlaEvaluation = { reminded: 0, overdue: 0, escalated: 0 };
    for (const t of rows) {
      const inst = await this.engine.loadInstance(trx, t.instance_id);
      if (!inst) continue;
      const due = t.due_at;
      const base = { id: t.id, document_id: t.document_id, title: t.title };
      const assignee: Recipient = { type: t.assignee_type, id: t.assignee_id };
      if (t.remind_at && t.remind_at <= now && !t.reminded_at && due && due > now) {
        await trx.updateTable('workflow_task').set({ reminded_at: now, row_version: sql<number>`row_version + 1` }).where('id', '=', t.id).execute();
        await this.engine.event(trx, inst, 'task_reminded', { taskId: t.id, stepKey: t.step_key, data: { dueAt: due.toISOString() } });
        await this.outbox.emit(trx, TaskReminded, { aggregateId: t.id, documentId: t.document_id, payload: { ...taskPayload(t), dueAt: due.toISOString() }, actor: SYSTEM });
        await this.audit.record(trx, { action: 'task.reminded', resourceType: 'workflow_task', resourceId: t.id, documentId: t.document_id, details: { title: t.title }, actor: SYSTEM });
        await this.notifier.reminder(trx, base, assignee, due, false);
        out.reminded += 1;
      }
      if (due && due <= now && !t.overdue_at) {
        await trx.updateTable('workflow_task').set({ overdue_at: now, row_version: sql<number>`row_version + 1` }).where('id', '=', t.id).execute();
        await this.engine.event(trx, inst, 'task_overdue', { taskId: t.id, stepKey: t.step_key, data: { dueAt: due.toISOString() } });
        await this.outbox.emit(trx, TaskOverdue, { aggregateId: t.id, documentId: t.document_id, payload: { ...taskPayload(t), dueAt: due.toISOString() }, actor: SYSTEM });
        await this.audit.record(trx, { action: 'task.overdue', resourceType: 'workflow_task', resourceId: t.id, documentId: t.document_id, details: { title: t.title }, actor: SYSTEM });
        out.overdue += 1;
      }
      if (t.escalate_at && t.escalate_at <= now && !t.escalated_at && t.escalation) {
        await this.escalate(trx, t, inst, base, assignee, t.escalation, now);
        out.escalated += 1;
      }
    }
    return out;
  }

  private async escalate(trx: Tx, t: SlaRow, inst: NonNullable<Awaited<ReturnType<WorkflowEngine['loadInstance']>>>, base: { id: string; document_id: string; title: string }, assignee: Recipient, cfg: NonNullable<SlaRow['escalation']>, now: Date): Promise<void> {
    const to = cfg.to;
    const bump = { escalated_at: now, row_version: sql<number>`row_version + 1` };
    let next: TaskRow = t;
    if (cfg.action === 'reassign' && to) {
      await trx
        .updateTable('workflow_task')
        .set({ ...bump, assignee_type: to.type, assignee_id: to.id, claimed_by: null, claimed_at: null })
        .where('id', '=', t.id)
        .execute();
      await revokeForTask(trx, t.id);
      await grantForTask(trx, t.document_id, t.id, to);
      next = { ...t, assignee_type: to.type, assignee_id: to.id, claimed_by: null };
    } else if (cfg.action === 'escalate' && to) {
      await trx.updateTable('workflow_task').set({ ...bump, escalated_to_type: to.type, escalated_to_id: to.id }).where('id', '=', t.id).execute();
      await grantForTask(trx, t.document_id, t.id, to);
      next = { ...t, escalated_to_type: to.type, escalated_to_id: to.id };
    } else {
      await trx.updateTable('workflow_task').set(bump).where('id', '=', t.id).execute();
    }
    await this.engine.event(trx, inst, 'task_escalated', { taskId: t.id, stepKey: t.step_key, data: { action: cfg.action, to, from: assignee } });
    // Realtime goes to the new holder; the one who lost the task is named as previous so their inbox refreshes too.
    const holder: Recipient = cfg.action === 'reassign' && to ? to : cfg.action === 'escalate' && to ? to : assignee;
    await this.outbox.emit(trx, TaskEscalated, {
      aggregateId: t.id,
      documentId: t.document_id,
      payload: {
        ...taskPayload({ ...next, assignee_type: holder.type, assignee_id: holder.id }),
        action: cfg.action,
        ...(holder.id !== assignee.id ? { previousAssigneeType: assignee.type, previousAssigneeId: assignee.id } : {}),
      },
      actor: SYSTEM,
    });
    await this.audit.record(trx, { action: 'task.escalated', resourceType: 'workflow_task', resourceId: t.id, documentId: t.document_id, details: { title: t.title, action: cfg.action, ...(to ? { to } : {}) }, actor: SYSTEM });
    if (cfg.action === 'remind') await this.notifier.reminder(trx, base, assignee, t.due_at, true);
    else await this.notifier.escalated(trx, base, [holder, assignee]);
  }
}
