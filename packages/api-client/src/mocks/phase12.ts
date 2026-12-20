import { http, HttpResponse, type HttpHandler } from 'msw';
import type { TaskCommentOutput, TaskPageOutput } from '../generated/model';
import { problem, storage } from './common';
import { permissionsOf } from './identity';
import { aclDenied, ctx, docCtx, type Ctx } from './phase1';
import {
  counts,
  defOf,
  detail,
  docOf,
  enter,
  event,
  fieldsOf,
  instanceView,
  newTaskId,
  nextStep,
  refOf,
  startRun,
  stateOf,
  summary,
  view,
  type StepDef,
  type WfState,
  type WfTask,
} from './phase12engine';
import { bumpDoc, rightsFor } from './world';

const iso = (ms = Date.now()) => new Date(ms).toISOString();

/**
 * Phase 12 mock endpoints (UI stream): workflow definitions, the runs on a document and the task inbox. Contract:
 * docs/planning/phase12-interfaces.md. The engine and seed are in `./phase12engine`.
 * Knobs: `dms.mock.workflow.takenByOther=1` (claim and complete answer 409 TASK_CLAIMED), `dms.mock.workflow.closed=1` (TASK_CLOSED).
 */

const notFound = () =>
  problem(404, 'NOT_FOUND', 'Task not found', 'The task does not exist or you cannot see it.');

function taskCtx(request: Request, id: unknown): { c: Ctx; st: WfState; w: WfTask } | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  const st = stateOf(c.world);
  const w = st.tasks.find((x) => x.task.id === String(id));
  if (!w || !rightsFor(c.world, c.me, 'document', w.task.documentId).includes('readMeta'))
    return notFound();
  return { c, st, w };
}

const taken = () =>
  problem(409, 'TASK_CLAIMED', 'Claimed by someone else', 'Another person holds this task.');
const closedTask = () =>
  problem(409, 'TASK_CLOSED', 'This task is closed', 'The task was completed or cancelled.');

const withEtag = <T extends { rowVersion: number }>(body: T, status = 200) =>
  HttpResponse.json(body, { status, headers: { ETag: `W/"${body.rowVersion}"` } });

/* ------------------------------------------------------------------ handlers */

export const phase12Handlers: HttpHandler[] = [
  /* definitions */
  http.get('*/api/v1/workflow-defs', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const url = new URL(request.url);
    const admin = permissionsOf(c.world.dir, c.me).includes('admin.workflows');
    const key = url.searchParams.get('key');
    const all = url.searchParams.get('versions') === 'all';
    const enabled = url.searchParams.get('enabled');
    let list = st.defs.filter((d) => admin || d.enabled);
    if (key) list = list.filter((d) => d.key === key);
    if (!all)
      list = list.filter((d) => !list.some((o) => o.key === d.key && o.version > d.version));
    if (enabled) list = list.filter((d) => String(d.enabled) === enabled);
    return HttpResponse.json({ items: list.map(summary), nextCursor: null });
  }),
  http.get('*/api/v1/workflow-defs/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!permissionsOf(c.world.dir, c.me).includes('admin.workflows'))
      return problem(404, 'NOT_FOUND', 'Definition not found');
    const d = stateOf(c.world).defs.find((x) => x.id === String(params.id));
    if (!d) return problem(404, 'NOT_FOUND', 'Definition not found');
    return withEtag({
      ...d,
      runningInstances: stateOf(c.world).instances.filter(
        (i) => i.status === 'running' && i.defKey === d.key && i.defVersion === d.version,
      ).length,
    });
  }),
  ...(['enable', 'disable'] as const).map((verb) =>
    http.post(`*/api/v1/workflow-defs/:id/${verb}`, ({ request, params }) => {
      const c = ctx(request);
      if (c instanceof Response) return c;
      if (!permissionsOf(c.world.dir, c.me).includes('admin.workflows')) return aclDenied();
      const st = stateOf(c.world);
      const d = st.defs.find((x) => x.id === String(params.id));
      if (!d) return problem(404, 'NOT_FOUND', 'Definition not found');
      if (verb === 'enable') {
        for (const o of st.defs) if (o.key === d.key) o.enabled = o === d;
      } else d.enabled = false;
      d.rowVersion += 1;
      return withEtag(d);
    }),
  ),

  /* runs on a document */
  http.get('*/api/v1/documents/:id/workflows', ({ request, params }) => {
    const c = docCtx(request, params.id);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const items = st.instances
      .filter((i) => i.documentId === c.md.doc.id)
      .sort((a, b) => b.runNo - a.runNo);
    return HttpResponse.json({ items: items.map((i) => instanceView(c.world, st, i, c)) });
  }),
  http.post('*/api/v1/documents/:id/workflows', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'startWorkflow');
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const body = (await request.json().catch(() => ({}))) as { definitionKey?: string };
    const def = st.defs.find((d) => d.key === body.definitionKey && d.enabled);
    if (!def)
      return problem(
        body.definitionKey && st.defs.some((d) => d.key === body.definitionKey) ? 422 : 400,
        st.defs.some((d) => d.key === body.definitionKey)
          ? 'WORKFLOW_DEFINITION_DISABLED'
          : 'VALIDATION_FAILED',
        'This workflow cannot be started',
      );
    if (st.instances.some((i) => i.documentId === c.md.doc.id && i.status === 'running'))
      return problem(
        409,
        'WORKFLOW_RUNNING',
        'A workflow is already running',
        'Cancel it or wait for it to finish.',
      );
    if (c.md.doc.status !== 'filed' && c.md.doc.status !== 'active')
      return problem(
        422,
        'WORKFLOW_NOT_STARTABLE',
        'The document cannot be sent through a workflow',
        `Its status is ${c.md.doc.status}.`,
      );
    const inst = startRun(c.world, st, c.md, def, c.user);
    return HttpResponse.json(instanceView(c.world, st, inst, c), { status: 201 });
  }),
  http.post('*/api/v1/workflows/:id/cancel', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const inst = st.instances.find((i) => i.id === String(params.id));
    if (!inst) return problem(404, 'NOT_FOUND', 'Workflow not found');
    if (inst.status !== 'running') return problem(409, 'TASK_CLOSED', 'This workflow has ended');
    const body = (await request.json().catch(() => ({}))) as { reason?: string };
    for (const w of st.tasks.filter(
      (x) => x.task.instanceId === inst.id && x.task.status === 'open',
    )) {
      w.task.status = 'cancelled';
      event(inst, 'task_cancelled', null, {
        stepKey: w.task.stepKey,
        taskId: w.task.id,
        taskTitle: w.task.title,
      });
    }
    inst.status = 'cancelled';
    inst.endedAt = iso();
    inst.currentStep = null;
    event(inst, 'cancelled', c.user, { comment: body.reason ?? null });
    const md = docOf(c.world, inst.documentId);
    md.doc.status = 'filed';
    bumpDoc(md);
    return HttpResponse.json(instanceView(c.world, st, inst, c));
  }),

  /* tasks */
  http.get('*/api/v1/tasks', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const url = new URL(request.url);
    const viewName = url.searchParams.get('view') ?? 'mine';
    const status = url.searchParams.get('status') ?? 'open';
    const overdue = url.searchParams.get('overdue');
    const documentId = url.searchParams.get('documentId');
    let items = st.tasks
      .filter((w) => rightsFor(c.world, c.me, 'document', w.task.documentId).includes('readMeta'))
      .map((w) => view(c.world, w, c.me));
    if (viewName === 'mine')
      items = items.filter(
        (t) =>
          t.claimedByMe ||
          (t.assignee.type === 'user' && t.assignee.id === c.me.user.id) ||
          (status === 'completed' && t.completedBy?.id === c.me.user.id),
      );
    if (viewName === 'queue') items = items.filter((t) => t.canClaim);
    if (status !== 'all')
      items = items.filter((t) =>
        status === 'open' ? t.status === 'open' : t.status === 'completed',
      );
    if (overdue) items = items.filter((t) => String(t.overdue) === overdue);
    if (documentId) items = items.filter((t) => t.documentId === documentId);
    items.sort(
      (a, b) =>
        (a.dueAt ?? '9').localeCompare(b.dueAt ?? '9') || a.createdAt.localeCompare(b.createdAt),
    );
    const page: TaskPageOutput = { items, nextCursor: null, counts: counts(c.world, st, c.me) };
    return HttpResponse.json(page);
  }),
  http.get('*/api/v1/tasks/:id', ({ request, params }) => {
    const r = taskCtx(request, params.id);
    if (r instanceof Response) return r;
    const d = detail(r.c.world, r.st, r.w, r.c.me);
    return withEtag(d);
  }),
  http.post('*/api/v1/tasks/:id/claim', ({ request, params }) => {
    const r = taskCtx(request, params.id);
    if (r instanceof Response) return r;
    const { c, st, w } = r;
    if (w.task.status !== 'open') return closedTask();
    if (
      storage().getItem('dms.mock.workflow.takenByOther') === '1' ||
      (w.task.claimedBy && w.task.claimedBy.id !== c.me.user.id)
    )
      return taken();
    if (!w.candidates.includes(c.me.user.id))
      return problem(403, 'TASK_NOT_ELIGIBLE', 'You cannot claim this task');
    if (!w.task.claimedBy) {
      w.task.claimedBy = refOf(c.user);
      w.task.rowVersion += 1;
      event(
        st.instances.find((i) => i.id === w.task.instanceId)!,
        'task_claimed',
        c.user,
        {
          stepKey: w.task.stepKey,
          stepName: w.stepName,
          taskId: w.task.id,
          taskTitle: w.task.title,
        },
      );
    }
    return withEtag(detail(c.world, st, w, c.me));
  }),
  http.post('*/api/v1/tasks/:id/release', ({ request, params }) => {
    const r = taskCtx(request, params.id);
    if (r instanceof Response) return r;
    const { c, st, w } = r;
    if (w.task.status !== 'open') return closedTask();
    if (w.task.claimedBy && w.task.claimedBy.id !== c.me.user.id) return taken();
    if (w.task.claimedBy) {
      w.task.claimedBy = null;
      w.task.rowVersion += 1;
      event(
        st.instances.find((i) => i.id === w.task.instanceId)!,
        'task_released',
        c.user,
        {
          stepKey: w.task.stepKey,
          stepName: w.stepName,
          taskId: w.task.id,
          taskTitle: w.task.title,
        },
      );
    }
    return withEtag(detail(c.world, st, w, c.me));
  }),
  http.post('*/api/v1/tasks/:id/comments', async ({ request, params }) => {
    const r = taskCtx(request, params.id);
    if (r instanceof Response) return r;
    const body = (await request.json().catch(() => ({}))) as { body?: string };
    if (!body.body?.trim()) return problem(400, 'VALIDATION_FAILED', 'The comment is empty');
    const comment: TaskCommentOutput = {
      id: newTaskId(r.c.world),
      author: refOf(r.c.user),
      body: body.body.trim(),
      createdAt: iso(),
    };
    r.w.comments.push(comment);
    return HttpResponse.json(comment, { status: 201 });
  }),
  http.post('*/api/v1/tasks/:id/complete', async ({ request, params }) => {
    const r = taskCtx(request, params.id);
    if (r instanceof Response) return r;
    const { c, st, w } = r;
    const body = (await request.json().catch(() => ({}))) as { outcome?: string; comment?: string };
    if (storage().getItem('dms.mock.workflow.closed') === '1' || w.task.status !== 'open')
      return closedTask();
    if (
      storage().getItem('dms.mock.workflow.takenByOther') === '1' ||
      (w.task.claimedBy && w.task.claimedBy.id !== c.me.user.id)
    )
      return taken();
    if (!w.candidates.includes(c.me.user.id))
      return problem(403, 'TASK_NOT_ELIGIBLE', 'You are not an assignee of this task');
    const outcome = w.task.outcomes.find((o) => o.key === body.outcome);
    if (!outcome) return problem(400, 'VALIDATION_FAILED', 'Unknown outcome');
    const comment = body.comment?.trim() || null;
    if (outcome.commentRequired && !comment)
      return problem(
        422,
        'COMMENT_REQUIRED',
        'A comment is required for this outcome',
        `Say why you chose "${outcome.label}".`,
      );
    const inst = st.instances.find((i) => i.id === w.task.instanceId)!;
    const def = defOf(st, inst);
    if (!w.task.claimedBy) {
      w.task.claimedBy = refOf(c.user);
      event(inst, 'task_claimed', c.user, {
        stepKey: w.task.stepKey,
        stepName: w.stepName,
        taskId: w.task.id,
        taskTitle: w.task.title,
      });
    }
    Object.assign(w.task, {
      status: 'completed',
      outcome: outcome.key,
      comment,
      completedBy: refOf(c.user),
      completedAt: iso(),
      rowVersion: w.task.rowVersion + 1,
    });
    const idx = inst.tasks.findIndex((t) => t.id === w.task.id);
    if (idx >= 0) inst.tasks[idx] = w.task;
    event(inst, 'task_completed', c.user, {
      stepKey: w.task.stepKey,
      stepName: w.stepName,
      taskId: w.task.id,
      taskTitle: w.task.title,
      outcome: outcome.key,
      comment,
    });
    const stepDef = (def.definition.steps as Record<string, StepDef>)[w.task.stepKey]!;
    const md = docOf(c.world, inst.documentId);
    enter(
      c.world,
      st,
      inst,
      def,
      nextStep(stepDef.outcomes![outcome.key]!.next, fieldsOf(st, md.doc.id, md.doc.name)),
      c.user,
    );
    return withEtag(detail(c.world, st, w, c.me));
  }),
];
