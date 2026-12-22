import type {
  NotificationOutput,
  TaskDetailOutput,
  TaskOutput,
  UserSummary,
  WorkflowDefOutput,
  WorkflowDefSummaryOutput,
  WorkflowHistoryEventOutput,
  WorkflowInstanceOutput,
} from '../generated/model';
import { MOCK_IDS, permissionsOf, type MockUser } from './identity';
import {
  addActivity,
  bumpDoc,
  createDoc,
  newId,
  rightsFor,
  type MockWorld,
  type WfState,
  type WfTask,
} from './world';

export type { WfState, WfTask };

/**
 * Phase 12 mock engine (UI stream): the definition interpreter, runs, tasks and the seed behind `./phase12` (handlers). The state lives in
 * `world.workflow` (plain data, so it survives the page reloads of a user switch). `dms.mock.sample=phase12` seeds the `invoice-approval` workflow
 * (AP clerks -> manager above 1 000), INV-4800 waiting in the AP clerks queue, INV-4790 with an overdue manager task for Maria and INV-4801
 * (Active) for a manual start. Kept apart from the handlers so `common.ts` can seed without importing the route helpers (no import cycle).
 */

export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const DAY = 24 * 3600_000;
export const AP_CLERKS = '0190f2a0-0000-7000-8000-0000000012a1';
export const AP_LEADS = '0190f2a0-0000-7000-8000-0000000012a2';

/** Adds an in-app notification for a user (newest first); the bell and `GET /notifications` read them. */
export function notify(
  world: MockWorld,
  userId: string,
  eventType: NotificationOutput['eventType'],
  title: string,
  body: string | null,
  taskId: string,
  documentId: string,
  atMs = Date.now(),
) {
  const st = stateOf(world);
  (st.notifications ??= []).unshift({
    id: newId(world),
    userId,
    eventType,
    title,
    body,
    link: `/tasks/${taskId}`,
    documentId,
    taskId,
    read: false,
    readAt: null,
    createdAt: iso(atMs),
  });
}

/* ------------------------------------------------------------------ definition and engine */

export interface StepDef {
  type: 'task' | 'parallel' | 'end';
  name?: string;
  title?: string;
  assignee?: { type: 'user' | 'group' | 'role'; id: string };
  dueIn?: string;
  outcomes?: Record<string, { label: string; next: unknown; commentRequired?: boolean }>;
  result?: 'approved' | 'rejected';
}

export function invoiceDefinition(
  managerId: string,
  name = 'Invoice approval',
): Record<string, unknown> {
  return {
    key: 'invoice-approval',
    name,
    description: 'The AP clerks review the invoice; above 1 000 the manager approves it too.',
    trigger: { templateKey: 'invoice' },
    start: 'review',
    steps: {
      review: {
        type: 'task',
        name: 'Review',
        title: 'Review invoice {invoiceNo}',
        assignee: { type: 'group', id: AP_CLERKS },
        dueIn: 'P2D',
        outcomes: {
          approve: {
            label: 'Approve',
            next: [
              { when: { '>': [{ var: 'amount' }, 1000] }, next: 'manager' },
              { next: 'approved' },
            ],
          },
          reject: { label: 'Reject', next: 'rejected', commentRequired: true },
        },
      },
      manager: {
        type: 'task',
        name: 'Manager approval',
        title: 'Manager approval {invoiceNo}',
        assignee: { type: 'user', id: managerId },
        dueIn: 'P3D',
        outcomes: {
          approve: { label: 'Approve', next: 'approved' },
          reject: { label: 'Reject', next: 'rejected', commentRequired: true },
        },
      },
      approved: { type: 'end', result: 'approved' },
      rejected: { type: 'end', result: 'rejected' },
    },
  };
}

/** Money counts as its amount (phase12-interfaces.md section 1). */
export const money = (v: unknown) =>
  v && typeof v === 'object' && 'amount' in v ? (v as { amount: unknown }).amount : v;

/** The JSONLogic subset the mock definitions use. */
export function logic(expr: unknown, data: Record<string, unknown>): unknown {
  if (!expr || typeof expr !== 'object') return expr;
  const [op, args] = Object.entries(expr as Record<string, unknown>)[0] ?? [];
  const a = (Array.isArray(args) ? args : [args]).map((x) => logic(x, data));
  switch (op) {
    case 'var':
      return money(data[String(a[0])]);
    case '>':
      return Number(a[0]) > Number(a[1]);
    case '>=':
      return Number(a[0]) >= Number(a[1]);
    case '<':
      return Number(a[0]) < Number(a[1]);
    case '<=':
      return Number(a[0]) <= Number(a[1]);
    case '==':
    case '===':
      return a[0] === a[1];
    default:
      return false;
  }
}

export function nextStep(next: unknown, data: Record<string, unknown>): string {
  if (typeof next === 'string') return next;
  for (const e of next as Array<{ when?: unknown; next: string }>)
    if (e.when === undefined || logic(e.when, data)) return e.next;
  return '';
}

export const dueMs = (iso8601: string | undefined): number | null => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?$/.exec(iso8601 ?? '');
  return m ? (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600_000 : null;
};

export const fill = (title: string, fields: Record<string, unknown>) =>
  title.replace(/\{(\w+)\}/g, (_m, k: string) => {
    const hit = Object.entries(fields).find(
      ([f]) => f.toLowerCase().replace(/_/g, '') === k.toLowerCase().replace(/_/g, ''),
    );
    return hit ? String(hit[1]) : '';
  });

/* ------------------------------------------------------------------ state */

export const summary = (d: WorkflowDefOutput): WorkflowDefSummaryOutput => {
  const { definition: _d, createdBy: _c, runningInstances: _r, ...rest } = d;
  void [_d, _c, _r];
  return rest;
};

export function stateOf(world: MockWorld): WfState {
  if (!world.workflow) {
    const maria = world.dir.users.find((u) => u.username === 'maria')?.user.id ?? MOCK_IDS.maria;
    const admin = world.dir.users.find((u) => u.username === 'admin')?.user ?? world.tenant.user;
    const def = (version: number, enabled: boolean, name: string): WorkflowDefOutput => {
      const definition = invoiceDefinition(maria, name);
      return {
        id: `0190f2a0-0000-7000-8000-00000000d${version}0`,
        key: 'invoice-approval',
        version,
        name,
        description: 'The AP clerks review the invoice; above 1 000 the manager approves it too.',
        enabled,
        triggerTemplateKey: 'invoice',
        autoStart: true,
        stepCount: 4,
        createdAt: iso(Date.parse('2026-12-01T09:00:00Z') + version * DAY),
        rowVersion: 1,
        definition,
        createdBy: { id: admin.id, displayName: admin.displayName },
        runningInstances: 0,
      };
    };
    const nda = def(1, false, 'NDA review');
    nda.id = '0190f2a0-0000-7000-8000-00000000d900';
    nda.key = 'nda-review';
    nda.triggerTemplateKey = null;
    nda.autoStart = false;
    nda.description = 'Legal reviews incoming NDAs.';
    nda.stepCount = 3;
    world.workflow = {
      defs: [def(1, false, 'Invoice approval'), def(2, true, 'Invoice approval'), nda],
      instances: [],
      tasks: [],
      fields: {},
      groups: [
        { id: AP_CLERKS, name: 'AP clerks', members: [MOCK_IDS.alice] },
        { id: AP_LEADS, name: 'AP leads', members: [MOCK_IDS.bob] },
      ],
    };
  }
  return world.workflow;
}

export const refOf = (u: UserSummary) => ({ id: u.id, displayName: u.displayName });
export const userById = (world: MockWorld, id: string) =>
  world.dir.users.find((u) => u.user.id === id)?.user;

export function event(
  inst: WorkflowInstanceOutput,
  kind: WorkflowHistoryEventOutput['kind'],
  actor: UserSummary | null,
  extra: Partial<WorkflowHistoryEventOutput> = {},
) {
  inst.history.push({
    seq: inst.history.length + 1,
    kind,
    stepKey: null,
    stepName: null,
    taskId: null,
    taskTitle: null,
    actor: actor ? refOf(actor) : null,
    outcome: null,
    comment: null,
    at: iso(),
    ...extra,
  });
}

export const fieldsOf = (st: WfState, docId: string, name: string): Record<string, unknown> => {
  if (!st.fields[docId]) {
    const no = /INV-\d+/.exec(name)?.[0] ?? name;
    st.fields[docId] = {
      invoice_no: no,
      vendor: 'Acme SA',
      amount: { amount: 4800, currency: 'EUR' },
    };
  }
  return st.fields[docId]!;
};

/** Enters a step: a task step creates its task, an end step finishes the run and sets the document status. */
export function enter(
  world: MockWorld,
  st: WfState,
  inst: WorkflowInstanceOutput,
  def: WorkflowDefOutput,
  key: string,
  actor: UserSummary | null,
) {
  const step = (def.definition.steps as Record<string, StepDef>)[key]!;
  const md = world.documents.get(inst.documentId)!;
  if (step.type === 'end') {
    inst.status = 'completed';
    inst.result = step.result ?? 'approved';
    inst.endedAt = iso();
    inst.currentStep = null;
    event(inst, 'completed', null, { outcome: inst.result });
    md.doc.status = inst.result === 'approved' ? 'active' : 'filed';
    bumpDoc(md);
    addActivity(world, md, 'workflow.completed', actor, null, { result: inst.result });
    return;
  }
  const fields = fieldsOf(st, md.doc.id, md.doc.name);
  const a = step.assignee!;
  const group = a.type === 'group' ? st.groups.find((g) => g.id === a.id) : undefined;
  const person = a.type === 'user' ? userById(world, a.id) : undefined;
  const title = fill(step.title ?? step.name ?? key, fields);
  const id = newId(world);
  const due = dueMs(step.dueIn);
  const task: TaskOutput = {
    id,
    instanceId: inst.id,
    documentId: md.doc.id,
    documentName: md.doc.name,
    folderId: md.doc.folderId,
    workflow: { key: inst.defKey, name: inst.defName, runNo: inst.runNo },
    stepKey: key,
    title,
    status: 'open',
    assignee: { type: a.type, id: a.id, displayName: group?.name ?? person?.displayName ?? null },
    claimedBy: null,
    claimedByMe: false,
    canComplete: false,
    canClaim: false,
    outcomes: Object.entries(step.outcomes ?? {}).map(([k, o]) => ({
      key: k,
      label: o.label,
      commentRequired: !!o.commentRequired,
    })),
    outcome: null,
    comment: null,
    completedBy: null,
    completedAt: null,
    dueAt: due === null ? null : iso(Date.now() + due),
    dueInMs: due,
    overdue: false,
    slaState: 'on_time',
    remindAt: null,
    escalateAt: null,
    escalationAction: null,
    escalatedAt: null,
    escalatedTo: null,
    delegatedFrom: null,
    canDelegate: false,
    createdAt: iso(),
    rowVersion: 1,
  };
  st.tasks.push({
    task,
    candidates: group ? group.members : [a.id],
    comments: [],
    stepName: step.name ?? key,
  });
  for (const uid of group ? group.members : [a.id])
    if (uid !== actor?.id) notify(world, uid, 'task.assigned', `Task assigned: ${title}`, md.doc.name, id, md.doc.id);
  inst.currentStep = { key, name: step.name ?? key };
  inst.tasks.push(task);
  event(inst, 'task_created', null, {
    stepKey: key,
    stepName: step.name ?? key,
    taskId: id,
    taskTitle: title,
  });
}

export function startRun(
  world: MockWorld,
  st: WfState,
  md: ReturnType<typeof docOf>,
  def: WorkflowDefOutput,
  by: UserSummary,
  startedAt = Date.now(),
): WorkflowInstanceOutput {
  const runNo = st.instances.filter((i) => i.documentId === md.doc.id).length + 1;
  const inst: WorkflowInstanceOutput = {
    id: newId(world),
    documentId: md.doc.id,
    defKey: def.key,
    defVersion: def.version,
    defName: def.name,
    runNo,
    status: 'running',
    result: null,
    startMode: 'manual',
    startedBy: refOf(by),
    startedAt: iso(startedAt),
    endedAt: null,
    currentStep: null,
    tasks: [],
    history: [],
    canCancel: true,
    awaiting: null,
    rowVersion: 1,
  };
  st.instances.push(inst);
  event(inst, 'started', by);
  md.doc.status = 'in_workflow';
  bumpDoc(md);
  addActivity(world, md, 'workflow.started', by, null, { workflow: def.key });
  enter(world, st, inst, def, def.definition.start as string, by);
  return inst;
}

export function docOf(world: MockWorld, id: string) {
  return world.documents.get(id)!;
}

/* ------------------------------------------------------------------ views */

export const isOverdue = (t: TaskOutput) =>
  t.status === 'open' && !!t.dueAt && Date.parse(t.dueAt) < Date.now();

/** `dms.mock.workflow.sla=overdue|escalated` forces open tasks to that SLA state (demos and tests without moving a clock). */
const forcedSla = (): string | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem('dms.mock.workflow.sla');
  } catch {
    return null;
  }
};

/** The task as the caller sees it. */
export function view(world: MockWorld, w: WfTask, me: MockUser): TaskOutput {
  const t = w.task;
  const mine = w.candidates.includes(me.user.id);
  const claimedByMe = t.claimedBy?.id === me.user.id;
  const open = t.status === 'open';
  const force = open ? forcedSla() : null;
  const lead = world.workflow?.groups.find((g) => g.name === 'AP leads') ?? null;
  let dueAt = t.dueAt;
  let escalatedAt = t.escalatedAt;
  let escalatedTo = t.escalatedTo;
  if (force === 'overdue' || force === 'escalated') {
    if (!dueAt || Date.parse(dueAt) > Date.now()) dueAt = iso(Date.now() - DAY);
  }
  if (force === 'escalated') {
    escalatedAt = escalatedAt ?? iso(Date.now() - 3600_000);
    escalatedTo = escalatedTo ?? { type: 'group', id: lead?.id ?? AP_CLERKS, displayName: lead?.name ?? 'AP leads' };
  }
  const overdue = open && !!dueAt && Date.parse(dueAt) < Date.now();
  const left = dueAt ? Date.parse(dueAt) - Date.now() : Infinity;
  const slaState: TaskOutput['slaState'] = !open
    ? t.slaState
    : escalatedAt
      ? 'escalated'
      : overdue
        ? 'overdue'
        : left < DAY
          ? 'due_soon'
          : 'on_time';
  const admin = permissionsOf(world.dir, me).includes('admin.workflows');
  return {
    ...t,
    dueAt,
    escalatedAt,
    escalatedTo,
    escalationAction: escalatedAt ? 'escalate' : t.escalationAction,
    slaState,
    claimedByMe,
    overdue,
    dueInMs: dueAt ? Date.parse(dueAt) - Date.now() : null,
    canComplete: open && mine && (!t.claimedBy || claimedByMe),
    canClaim: open && mine && !t.claimedBy && t.assignee.type !== 'user',
    canDelegate: open && ((mine && (!t.claimedBy || claimedByMe)) || admin),
  };
}

export const defOf = (st: WfState, inst: WorkflowInstanceOutput) =>
  st.defs.find((d) => d.key === inst.defKey && d.version === inst.defVersion)!;

export function instanceView(
  world: MockWorld,
  st: WfState,
  inst: WorkflowInstanceOutput,
  c: { world: MockWorld; me: MockUser },
): WorkflowInstanceOutput {
  const can =
    permissionsOf(world.dir, c.me).includes('admin.workflows') ||
    rightsFor(world, c.me, 'document', inst.documentId).includes('startWorkflow');
  return {
    ...inst,
    canCancel: inst.status === 'running' && can,
    tasks: st.tasks.filter((t) => t.task.instanceId === inst.id).map((t) => view(world, t, c.me)),
  };
}

export function detail(world: MockWorld, st: WfState, w: WfTask, me: MockUser): TaskDetailOutput {
  const t = view(world, w, me);
  const inst = st.instances.find((i) => i.id === t.instanceId)!;
  const md = docOf(world, t.documentId);
  return {
    ...t,
    document: {
      id: md.doc.id,
      name: md.doc.name,
      status: md.doc.status,
      mimeType: md.doc.currentVersion?.mime ?? null,
      versionNo: md.doc.currentVersion?.versionNo ?? null,
      templateName: 'Invoice',
      fields: fieldsOf(st, md.doc.id, md.doc.name),
    },
    siblings: [],
    history: inst.history,
    comments: w.comments,
    instanceStatus: inst.status,
  };
}

export const counts = (world: MockWorld, st: WfState, me: MockUser) => {
  const open = st.tasks.filter((w) => w.task.status === 'open').map((w) => view(world, w, me));
  const mine = open.filter(
    (t) => t.claimedByMe || (t.assignee.type === 'user' && t.assignee.id === me.user.id),
  );
  const queue = open.filter((t) => t.canClaim);
  return {
    mine: mine.length,
    queue: queue.length,
    overdue: [...mine, ...queue].filter((t) => t.overdue).length,
  };
};

/* ------------------------------------------------------------------ seed */

/** `dms.mock.sample=phase12`: see the header. */
export function seedWorkflowDemo(world: MockWorld) {
  const st = stateOf(world);
  const folder =
    [...world.folders.values()].find((f) => f.path === '/Finance/Invoices 2026') ??
    [...world.folders.values()][0]!;
  const alice = userById(world, MOCK_IDS.alice) ?? world.tenant.user;
  const maria = userById(world, MOCK_IDS.maria) ?? alice;
  const def = st.defs.find((d) => d.key === 'invoice-approval' && d.enabled)!;
  const at = Date.parse('2026-12-09T09:00:00.000Z');
  const mk = (name: string, amount: number, status: 'in_workflow' | 'active') => {
    const md = createDoc(world, {
      folderId: folder.id,
      name,
      contentType: 'application/pdf',
      createdBy: alice,
      createdAtMs: at,
      pageCount: 1,
      status,
    });
    st.fields[md.doc.id] = {
      invoice_no: /INV-\d+/.exec(name)![0],
      vendor: 'Acme SA',
      amount: { amount, currency: 'EUR' },
    };
    return md;
  };
  const a = mk('INV-4800.pdf', 4800, 'active');
  startRun(world, st, a, def, alice, at);
  // INV-4790: the clerk approved two days ago, the manager task is overdue.
  const b = mk('INV-4790.pdf', 3900, 'active');
  const run = startRun(world, st, b, def, alice, Date.now() - 6 * DAY);
  const review = st.tasks.find((w) => w.task.instanceId === run.id)!;
  review.task = {
    ...review.task,
    status: 'completed',
    outcome: 'approve',
    comment: 'Checked against the purchase order.',
    completedBy: refOf(alice),
    completedAt: iso(Date.now() - 4 * DAY),
    claimedBy: refOf(alice),
  };
  run.tasks[0] = review.task;
  event(run, 'task_completed', alice, {
    stepKey: 'review',
    stepName: 'Review',
    taskId: review.task.id,
    taskTitle: review.task.title,
    outcome: 'approve',
    comment: 'Checked against the purchase order.',
  });
  enter(world, st, run, def, 'manager', alice);
  const manager = st.tasks.find((w) => w.task.instanceId === run.id && w.task.status === 'open')!;
  manager.task.dueAt = iso(Date.now() - DAY);
  notify(world, maria.id, 'task.reminder', `Task overdue: ${manager.task.title}`, b.doc.name, manager.task.id, b.doc.id, Date.now() - 3600_000);
  mk('INV-4801.pdf', 4801, 'active').doc.status = 'active';
}

export { newId as newTaskId };
