/**
 * Workflow events (CORE, Phase 12; D-24). Thin: consumers re-read through the API.
 *  - `workflow.started`, `workflow.completed` (approved or rejected), `workflow.cancelled`: aggregate = the instance;
 *  - `task.created`, `task.claimed`, `task.released`, `task.completed`, `task.cancelled`, `task.commented`: aggregate = the task.
 * Task events carry the assignee so the realtime consumer can route them without a query.
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

const InstancePayload = z.object({
  instanceId: z.uuid(),
  documentId: z.uuid(),
  defKey: z.string(),
  defVersion: z.number().int(),
  runNo: z.number().int(),
});

const TaskPayload = z.object({
  taskId: z.uuid(),
  instanceId: z.uuid(),
  documentId: z.uuid(),
  assigneeType: z.enum(['user', 'group', 'role']),
  assigneeId: z.uuid(),
  claimedBy: z.uuid().nullable(),
  status: z.enum(['open', 'completed', 'cancelled']),
});

export const WorkflowStarted = defineEvent({ type: 'workflow.started', version: 1, aggregateType: 'workflow_instance', payload: InstancePayload.extend({ mode: z.enum(['auto', 'manual']) }) });
export const WorkflowCompleted = defineEvent({ type: 'workflow.completed', version: 1, aggregateType: 'workflow_instance', payload: InstancePayload.extend({ result: z.enum(['approved', 'rejected']) }) });
export const WorkflowCancelled = defineEvent({ type: 'workflow.cancelled', version: 1, aggregateType: 'workflow_instance', payload: InstancePayload });

export const TaskCreated = defineEvent({ type: 'task.created', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend({ dueAt: z.string().nullable() }) });
export const TaskClaimed = defineEvent({ type: 'task.claimed', version: 1, aggregateType: 'workflow_task', payload: TaskPayload });
export const TaskReleased = defineEvent({ type: 'task.released', version: 1, aggregateType: 'workflow_task', payload: TaskPayload });
export const TaskCompleted = defineEvent({ type: 'task.completed', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend({ outcome: z.string() }) });
export const TaskCancelled = defineEvent({ type: 'task.cancelled', version: 1, aggregateType: 'workflow_task', payload: TaskPayload });
export const TaskCommented = defineEvent({ type: 'task.commented', version: 1, aggregateType: 'workflow_task', payload: TaskPayload });

// Phase 13. Task events may carry the previous assignee so the realtime consumer also refreshes the one who lost the task.
const Previous = { previousAssigneeType: z.enum(['user', 'group', 'role']).optional(), previousAssigneeId: z.uuid().optional() };
export const TaskReminded = defineEvent({ type: 'task.reminded', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend({ dueAt: z.string().nullable() }) });
export const TaskOverdue = defineEvent({ type: 'task.overdue', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend({ dueAt: z.string().nullable() }) });
export const TaskEscalated = defineEvent({
  type: 'task.escalated',
  version: 1,
  aggregateType: 'workflow_task',
  payload: TaskPayload.extend({ action: z.enum(['remind', 'reassign', 'escalate']), ...Previous }),
});
export const TaskReassigned = defineEvent({ type: 'task.reassigned', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend(Previous) });
export const TaskDelegated = defineEvent({ type: 'task.delegated', version: 1, aggregateType: 'workflow_task', payload: TaskPayload.extend({ delegatedBy: z.uuid().nullable(), ...Previous }) });
export const WorkflowConnectorRequested = defineEvent({
  type: 'workflow.connector_requested',
  version: 1,
  aggregateType: 'workflow_instance',
  payload: InstancePayload.extend({ requestId: z.uuid(), connector: z.string(), stepKey: z.string(), request: z.record(z.string(), z.unknown()) }),
});
export const WorkflowConnectorReplied = defineEvent({
  type: 'workflow.connector_replied',
  version: 1,
  aggregateType: 'workflow_instance',
  payload: InstancePayload.extend({ requestId: z.uuid(), connector: z.string(), result: z.enum(['ok', 'error']) }),
});
export const NotificationCreated = defineEvent({
  type: 'notification.created',
  version: 1,
  aggregateType: 'notification',
  payload: z.object({ notificationId: z.uuid(), userId: z.uuid(), eventType: z.string(), email: z.boolean() }),
});

export const WORKFLOW_EVENTS = [
  WorkflowStarted,
  WorkflowCompleted,
  WorkflowCancelled,
  TaskCreated,
  TaskClaimed,
  TaskReleased,
  TaskCompleted,
  TaskCancelled,
  TaskCommented,
  TaskReminded,
  TaskOverdue,
  TaskEscalated,
  TaskReassigned,
  TaskDelegated,
  WorkflowConnectorRequested,
  WorkflowConnectorReplied,
  NotificationCreated,
] as const;
