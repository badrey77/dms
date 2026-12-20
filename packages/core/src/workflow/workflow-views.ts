import { Injectable } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import type { SlaState, Task, UserRef, WorkflowHistoryEvent } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { taskOutcomes, type WorkflowDefinition } from '@dms/domain/workflow';
import { UsersService } from '../iam/users.service.js';
import { Clock } from '../platform/clock.js';
import { parseStoredDefinition } from './workflow-engine.service.js';

/** The columns a Task DTO needs: the task, its instance and its document. */
export function taskQuery(trx: Tx) {
  return trx
    .selectFrom('workflow_task as t')
    .innerJoin('workflow_instance as i', (j) => j.onRef('i.id', '=', 't.instance_id').onRef('i.tenant_id', '=', 't.tenant_id'))
    .innerJoin('document as d', (j) => j.onRef('d.id', '=', 't.document_id').onRef('d.tenant_id', '=', 't.tenant_id'))
    .where('d.deleted_at', 'is', null);
}

export const TASK_FIELDS = [
  't.id',
  't.instance_id',
  't.document_id',
  't.step_key',
  't.title',
  't.status',
  't.assignee_type',
  't.assignee_id',
  't.claimed_by',
  't.outcome',
  't.comment',
  't.completed_by',
  't.completed_at',
  't.due_at',
  't.created_at',
  't.row_version',
  't.remind_at',
  't.escalate_at',
  't.escalation',
  't.escalated_at',
  't.escalated_to_type',
  't.escalated_to_id',
  't.delegated_from',
  'i.def_id',
  'i.def_key',
  'i.def_name',
  'i.run_no',
  'd.name as document_name',
  'd.folder_id as folder_id',
] as const;

export interface TaskFullRow {
  id: string;
  instance_id: string;
  document_id: string;
  step_key: string;
  title: string;
  status: 'open' | 'completed' | 'cancelled';
  assignee_type: 'user' | 'group' | 'role';
  assignee_id: string;
  claimed_by: string | null;
  outcome: string | null;
  comment: string | null;
  completed_by: string | null;
  completed_at: Date | null;
  due_at: Date | null;
  created_at: Date;
  row_version: number;
  remind_at: Date | null;
  escalate_at: Date | null;
  escalation: { action: 'remind' | 'reassign' | 'escalate'; to: { type: string; id: string } | null } | null;
  escalated_at: Date | null;
  escalated_to_type: 'user' | 'group' | 'role' | null;
  escalated_to_id: string | null;
  delegated_from: string | null;
  def_id: string;
  def_key: string;
  def_name: string;
  run_no: number;
  document_name: string;
  folder_id: string | null;
}

function holds(type: 'user' | 'group' | 'role', id: string, p: Pick<Principal, 'userId' | 'groupIds' | 'roleIds'>): boolean {
  if (type === 'user') return id === p.userId;
  if (type === 'group') return p.groupIds.includes(id);
  return p.roleIds.includes(id);
}

/** The assignee, or the escalation target of an `escalate` action (T13.01), is eligible to act on the task. */
export function isEligible(
  t: Pick<TaskFullRow, 'assignee_type' | 'assignee_id'> & { escalated_to_type?: 'user' | 'group' | 'role' | null; escalated_to_id?: string | null },
  p: Pick<Principal, 'userId' | 'groupIds' | 'roleIds'>,
): boolean {
  if (holds(t.assignee_type, t.assignee_id, p)) return true;
  return !!t.escalated_to_type && !!t.escalated_to_id && holds(t.escalated_to_type, t.escalated_to_id, p);
}

/** SLA state at `now`: escalated once the escalation fired; overdue past `dueAt`; due_soon past the reminder point (or within 24 h without one). */
export function slaState(r: Pick<TaskFullRow, 'status' | 'due_at' | 'remind_at' | 'escalated_at'>, now: Date): SlaState {
  if (r.status !== 'open' || !r.due_at) return r.status === 'open' && r.escalated_at ? 'escalated' : 'on_time';
  if (r.escalated_at && r.escalated_at <= now) return 'escalated';
  if (r.due_at <= now) return 'overdue';
  const soon = r.remind_at ? r.remind_at <= now : r.due_at.getTime() - now.getTime() <= 24 * 3_600_000;
  return soon ? 'due_soon' : 'on_time';
}

/** DTO assembly shared by the tasks and the workflow instances APIs (batched lookups, no per-row queries). */
@Injectable()
export class WorkflowViews {
  constructor(
    private readonly users: UsersService,
    private readonly clock: Clock,
  ) {}

  async definitions(trx: Tx, defIds: Iterable<string>): Promise<Map<string, WorkflowDefinition>> {
    const ids = [...new Set(defIds)];
    const out = new Map<string, WorkflowDefinition>();
    if (!ids.length) return out;
    const rows = await trx.selectFrom('workflow_def').select(['id', 'definition']).where('id', 'in', ids).execute();
    for (const r of rows) out.set(r.id, parseStoredDefinition(r.definition));
    return out;
  }

  async tasks(trx: Tx, rows: readonly TaskFullRow[], me: Principal, defs?: Map<string, WorkflowDefinition>): Promise<Task[]> {
    if (!rows.length) return [];
    const definitions = defs ?? (await this.definitions(trx, rows.map((r) => r.def_id)));
    const users = await this.users.summaries(trx, rows.flatMap((r) => [r.claimed_by, r.completed_by, r.delegated_from, r.assignee_type === 'user' ? r.assignee_id : null, r.escalated_to_type === 'user' ? r.escalated_to_id : null]));
    const names = await this.principalNames(trx, rows);
    const now = await this.clock.now(trx);
    const admin = me.permissions.includes('admin.workflows');
    return rows.map((r): Task => {
      const def = definitions.get(r.def_id);
      const eligible = isEligible(r, me);
      const open = r.status === 'open';
      const ref = (id: string | null): UserRef | null => {
        if (!id) return null;
        const u = users.get(id);
        return { id, displayName: u?.displayName ?? null };
      };
      return {
        id: r.id,
        instanceId: r.instance_id,
        documentId: r.document_id,
        documentName: r.document_name,
        folderId: r.folder_id,
        workflow: { key: r.def_key, name: r.def_name, runNo: r.run_no },
        stepKey: r.step_key,
        title: r.title,
        status: r.status,
        assignee: { type: r.assignee_type, id: r.assignee_id, displayName: r.assignee_type === 'user' ? (users.get(r.assignee_id)?.displayName ?? null) : (names.get(`${r.assignee_type}:${r.assignee_id}`) ?? null) },
        claimedBy: ref(r.claimed_by),
        claimedByMe: r.claimed_by === me.userId,
        canComplete: open && eligible && (r.claimed_by === null || r.claimed_by === me.userId),
        canClaim: open && eligible && r.assignee_type !== 'user' && r.claimed_by === null,
        outcomes: def ? taskOutcomes(def, r.step_key) : [],
        outcome: r.outcome,
        comment: r.comment,
        completedBy: ref(r.completed_by),
        completedAt: r.completed_at ? r.completed_at.toISOString() : null,
        dueAt: r.due_at ? r.due_at.toISOString() : null,
        overdue: open && r.due_at !== null && r.due_at.getTime() < now.getTime(),
        dueInMs: r.due_at ? r.due_at.getTime() - now.getTime() : null,
        slaState: slaState(r, now),
        remindAt: r.remind_at ? r.remind_at.toISOString() : null,
        escalateAt: r.escalate_at ? r.escalate_at.toISOString() : null,
        escalationAction: r.escalation?.action ?? null,
        escalatedAt: r.escalated_at ? r.escalated_at.toISOString() : null,
        escalatedTo:
          r.escalated_to_type && r.escalated_to_id
            ? { type: r.escalated_to_type, id: r.escalated_to_id, displayName: r.escalated_to_type === 'user' ? (users.get(r.escalated_to_id)?.displayName ?? null) : (names.get(`${r.escalated_to_type}:${r.escalated_to_id}`) ?? null) }
            : null,
        delegatedFrom: ref(r.delegated_from),
        canDelegate: open && ((eligible && (r.claimed_by === null || r.claimed_by === me.userId)) || admin),
        createdAt: r.created_at.toISOString(),
        rowVersion: r.row_version,
      };
    });
  }

  private async principalNames(trx: Tx, rows: readonly TaskFullRow[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const pairs = rows.flatMap((r) => [
      { type: r.assignee_type, id: r.assignee_id },
      ...(r.escalated_to_type && r.escalated_to_id ? [{ type: r.escalated_to_type, id: r.escalated_to_id }] : []),
    ]);
    const groups = [...new Set(pairs.filter((r) => r.type === 'group').map((r) => r.id))];
    const roles = [...new Set(pairs.filter((r) => r.type === 'role').map((r) => r.id))];
    if (groups.length) for (const g of await trx.selectFrom('group').select(['id', 'name']).where('id', 'in', groups).execute()) out.set(`group:${g.id}`, g.name);
    if (roles.length) for (const g of await trx.selectFrom('role').select(['id', 'name']).where('id', 'in', roles).execute()) out.set(`role:${g.id}`, g.name);
    return out;
  }

  /** History of the given instances in `seq` order, with step names and task titles resolved. */
  async history(trx: Tx, instanceIds: readonly string[], defs: Map<string, WorkflowDefinition>, defOf: Map<string, string>): Promise<Map<string, WorkflowHistoryEvent[]>> {
    const out = new Map<string, WorkflowHistoryEvent[]>(instanceIds.map((id) => [id, []]));
    if (!instanceIds.length) return out;
    const rows = await trx
      .selectFrom('workflow_event as e')
      .leftJoin('workflow_task as t', (j) => j.onRef('t.id', '=', 'e.task_id').onRef('t.tenant_id', '=', 'e.tenant_id'))
      .select(['e.instance_id', 'e.seq', 'e.kind', 'e.step_key', 'e.task_id', 'e.actor_id', 'e.outcome', 'e.comment', 'e.created_at', 't.title as task_title'])
      .where(sql<boolean>`e.instance_id = any(${sql.val([...instanceIds])}::uuid[])`)
      .orderBy('e.instance_id')
      .orderBy('e.seq')
      .execute();
    const users = await this.users.summaries(trx, rows.map((r) => r.actor_id));
    for (const r of rows) {
      const def = defs.get(defOf.get(r.instance_id) ?? '');
      const stepName = r.step_key && def?.steps[r.step_key] ? (def.steps[r.step_key]!.name ?? r.step_key) : null;
      const u = r.actor_id ? users.get(r.actor_id) : undefined;
      out.get(r.instance_id)!.push({
        seq: r.seq,
        kind: r.kind as WorkflowHistoryEvent['kind'],
        stepKey: r.step_key,
        stepName,
        taskId: r.task_id,
        taskTitle: r.task_title,
        actor: r.actor_id ? { id: r.actor_id, displayName: u?.displayName ?? null } : null,
        outcome: r.outcome,
        comment: r.comment,
        at: r.created_at.toISOString(),
      });
    }
    return out;
  }
}
