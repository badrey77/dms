/**
 * Workflow approvals (Phase 12, D-24). See docs/planning/phase12-interfaces.md.
 *
 *   GET  /api/v1/workflow-defs                       any signed-in user (read-only list for the start dialog; `definition` only with admin.workflows)
 *   POST /api/v1/workflow-defs                       admin.workflows -> a new immutable version (key from the definition)
 *   POST /api/v1/workflow-defs/validate              admin.workflows -> {valid, errors[]}
 *   GET  /api/v1/workflow-defs/{id}                  admin.workflows
 *   POST /api/v1/workflow-defs/{id}/enable|disable   admin.workflows (one enabled version per key)
 *   GET  /api/v1/documents/{id}/workflows            READ -> instances of the document (newest first) with history
 *   POST /api/v1/documents/{id}/workflows            START_WORKFLOW -> WorkflowInstance (201)
 *   POST /api/v1/workflows/{id}/cancel               START_WORKFLOW on the document, or admin.workflows
 *   GET  /api/v1/tasks, GET /api/v1/tasks/{id}, POST /api/v1/tasks/{id}/claim|release|complete|comments
 */
import { z } from 'zod';

const Uuid = z.string().uuid();
const Iso = z.string();

export const WorkflowIssue = z.object({ path: z.string(), message: z.string() }).meta({ id: 'WorkflowIssue' });
export type WorkflowIssue = z.infer<typeof WorkflowIssue>;

/** The definition JSON is validated by `@dms/domain/workflow` (`WorkflowDefinitionSchema`); on the wire it is a free object. */
const DefinitionJson = z.record(z.string(), z.unknown()).describe('A workflow definition (see docs/planning/phase12-interfaces.md §1)');

export const WorkflowDefSummary = z
  .object({
    id: Uuid,
    key: z.string(),
    version: z.number().int(),
    name: z.string(),
    description: z.string().nullable(),
    enabled: z.boolean(),
    triggerTemplateKey: z.string().nullable().describe('Auto-start on document.filed for this template (null: manual start only or any template with a condition)'),
    autoStart: z.boolean(),
    stepCount: z.number().int(),
    createdAt: Iso,
    rowVersion: z.number().int(),
  })
  .meta({ id: 'WorkflowDefSummary' });
export type WorkflowDefSummary = z.infer<typeof WorkflowDefSummary>;

export const WorkflowDef = WorkflowDefSummary.extend({
  definition: DefinitionJson,
  createdBy: z.object({ id: Uuid, displayName: z.string().nullable() }).nullable(),
  runningInstances: z.number().int(),
}).meta({ id: 'WorkflowDef' });
export type WorkflowDef = z.infer<typeof WorkflowDef>;

export const WorkflowDefPage = z.object({ items: z.array(WorkflowDefSummary), nextCursor: z.string().nullable() }).meta({ id: 'WorkflowDefPage' });

export const ListWorkflowDefsQuery = z.object({
  key: z.string().max(63).optional(),
  versions: z.enum(['latest', 'all']).default('latest'),
  enabled: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListWorkflowDefsQuery = z.infer<typeof ListWorkflowDefsQuery>;

export const CreateWorkflowDefRequest = z
  .object({ definition: DefinitionJson, enabled: z.boolean().default(true).describe('Enable this version (the previously enabled version of the key is disabled)') })
  .meta({ id: 'CreateWorkflowDefRequest' });
export type CreateWorkflowDefRequest = z.infer<typeof CreateWorkflowDefRequest>;

export const ValidateWorkflowDefRequest = z.object({ definition: DefinitionJson }).meta({ id: 'ValidateWorkflowDefRequest' });
export const WorkflowDefValidation = z.object({ valid: z.boolean(), errors: z.array(WorkflowIssue) }).meta({ id: 'WorkflowDefValidation' });
export type WorkflowDefValidation = z.infer<typeof WorkflowDefValidation>;

export const WorkflowDefIdParam = z.object({ id: Uuid });

// ---- instances ----

export const WorkflowInstanceStatus = z.enum(['running', 'completed', 'cancelled']);
export const WorkflowResult = z.enum(['approved', 'rejected']);
const UserRef = z.object({ id: Uuid, displayName: z.string().nullable() });
export type UserRef = z.infer<typeof UserRef>;

export const WorkflowEventKind = z.enum(['started', 'task_created', 'task_claimed', 'task_released', 'task_completed', 'task_cancelled', 'completed', 'cancelled']);

export const WorkflowHistoryEvent = z
  .object({
    seq: z.number().int(),
    kind: WorkflowEventKind,
    stepKey: z.string().nullable(),
    stepName: z.string().nullable(),
    taskId: Uuid.nullable(),
    taskTitle: z.string().nullable(),
    actor: UserRef.nullable().describe('null for the system (auto start, cancelled sibling tasks)'),
    outcome: z.string().nullable(),
    comment: z.string().nullable(),
    at: Iso,
  })
  .meta({ id: 'WorkflowHistoryEvent' });
export type WorkflowHistoryEvent = z.infer<typeof WorkflowHistoryEvent>;

export const TaskAssignee = z.object({ type: z.enum(['user', 'group', 'role']), id: Uuid, displayName: z.string().nullable() }).meta({ id: 'TaskAssignee' });
export type TaskAssignee = z.infer<typeof TaskAssignee>;

export const TaskOutcome = z.object({ key: z.string(), label: z.string(), commentRequired: z.boolean() }).meta({ id: 'TaskOutcome' });
export type TaskOutcome = z.infer<typeof TaskOutcome>;

export const TaskStatus = z.enum(['open', 'completed', 'cancelled']);

export const Task = z
  .object({
    id: Uuid,
    instanceId: Uuid,
    documentId: Uuid,
    documentName: z.string(),
    folderId: Uuid.nullable(),
    workflow: z.object({ key: z.string(), name: z.string(), runNo: z.number().int() }),
    stepKey: z.string(),
    title: z.string(),
    status: TaskStatus,
    assignee: TaskAssignee,
    claimedBy: UserRef.nullable(),
    claimedByMe: z.boolean(),
    canComplete: z.boolean().describe('Open, you are an assignee (or the claimer) and nobody else holds the claim'),
    canClaim: z.boolean().describe('Open, a group or role task you belong to, not claimed'),
    outcomes: z.array(TaskOutcome),
    outcome: z.string().nullable(),
    comment: z.string().nullable().describe('The comment given on completion'),
    completedBy: UserRef.nullable(),
    completedAt: Iso.nullable(),
    dueAt: Iso.nullable().describe('SLA due date (null: none)'),
    overdue: z.boolean(),
    createdAt: Iso,
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Task' });
export type Task = z.infer<typeof Task>;

export const WorkflowInstance = z
  .object({
    id: Uuid,
    documentId: Uuid,
    defKey: z.string(),
    defVersion: z.number().int(),
    defName: z.string(),
    runNo: z.number().int(),
    status: WorkflowInstanceStatus,
    result: WorkflowResult.nullable(),
    startMode: z.enum(['auto', 'manual']),
    startedBy: UserRef.nullable(),
    startedAt: Iso,
    endedAt: Iso.nullable(),
    currentStep: z.object({ key: z.string(), name: z.string() }).nullable(),
    tasks: z.array(Task).describe('Tasks of the instance, oldest first (open ones are the current step)'),
    history: z.array(WorkflowHistoryEvent),
    canCancel: z.boolean(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'WorkflowInstance' });
export type WorkflowInstance = z.infer<typeof WorkflowInstance>;

export const WorkflowInstanceList = z.object({ items: z.array(WorkflowInstance) }).meta({ id: 'WorkflowInstanceList' });

export const StartWorkflowRequest = z
  .object({ definitionKey: z.string().min(1).max(63).describe('Key of an enabled definition (its enabled version is used)') })
  .meta({ id: 'StartWorkflowRequest' });
export type StartWorkflowRequest = z.infer<typeof StartWorkflowRequest>;

export const CancelWorkflowRequest = z.object({ reason: z.string().max(1000).optional() }).meta({ id: 'CancelWorkflowRequest' });
export type CancelWorkflowRequest = z.infer<typeof CancelWorkflowRequest>;

export const WorkflowIdParam = z.object({ id: Uuid });

// ---- tasks ----

export const TASK_VIEWS = ['mine', 'queue', 'all'] as const;

export const ListTasksQuery = z.object({
  view: z.enum(TASK_VIEWS).default('mine').describe('mine: assigned to me or claimed by me; queue: unclaimed group/role tasks I can claim; all: every task on documents I can read'),
  status: z.enum(['open', 'completed', 'all']).default('open'),
  documentId: Uuid.optional(),
  workflow: z.string().max(63).optional().describe('Definition key'),
  overdue: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
export type ListTasksQuery = z.infer<typeof ListTasksQuery>;

export const TaskCounts = z.object({ mine: z.number().int(), queue: z.number().int(), overdue: z.number().int().describe('Open tasks of mine that are past due') }).meta({ id: 'TaskCounts' });
export type TaskCounts = z.infer<typeof TaskCounts>;

export const TaskPage = z.object({ items: z.array(Task), nextCursor: z.string().nullable(), counts: TaskCounts }).meta({ id: 'TaskPage' });
export type TaskPage = z.infer<typeof TaskPage>;

export const TaskComment = z.object({ id: Uuid, author: UserRef, body: z.string(), createdAt: Iso }).meta({ id: 'TaskComment' });
export type TaskComment = z.infer<typeof TaskComment>;

export const TaskDetail = Task.extend({
  document: z.object({
    id: Uuid,
    name: z.string(),
    status: z.string(),
    mimeType: z.string().nullable(),
    versionNo: z.number().int().nullable(),
    templateName: z.string().nullable(),
    fields: z.record(z.string(), z.unknown()).describe('Metadata values by field key'),
  }),
  siblings: z.array(Task).describe('The other tasks of the same step (parallel steps)'),
  history: z.array(WorkflowHistoryEvent),
  comments: z.array(TaskComment),
  instanceStatus: WorkflowInstanceStatus,
}).meta({ id: 'TaskDetail' });
export type TaskDetail = z.infer<typeof TaskDetail>;

export const CompleteTaskRequest = z
  .object({ outcome: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), comment: z.string().max(4000).optional() })
  .meta({ id: 'CompleteTaskRequest' });
export type CompleteTaskRequest = z.infer<typeof CompleteTaskRequest>;

export const AddTaskCommentRequest = z.object({ body: z.string().trim().min(1).max(4000) }).meta({ id: 'AddTaskCommentRequest' });
export type AddTaskCommentRequest = z.infer<typeof AddTaskCommentRequest>;

export const TaskIdParam = z.object({ id: Uuid });
