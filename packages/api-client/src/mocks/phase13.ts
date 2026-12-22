import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  BulkTaskResultOutput,
  NotificationOutput,
  NotificationSettingOutput,
} from '../generated/model';
import { problem } from './common';
import { permissionsOf } from './identity';
import { ctx } from './phase1';
import {
  defOf,
  docOf,
  enter,
  event,
  fieldsOf,
  iso,
  nextStep,
  notify,
  refOf,
  stateOf,
  view,
  type StepDef,
  type WfTask,
} from './phase12engine';
import { rightsFor } from './world';

/**
 * Phase 13 mock endpoints (UI stream): notifications and settings, delegate, bulk complete. Contract: docs/planning/phase13-interfaces.md.
 * Notifications are created by the Phase 12 engine (`notify`: a task assigned) and by delegating; the SLA states come from `view` (knob
 * `dms.mock.workflow.sla=overdue|escalated`). State lives in `world.workflow` so it survives reloads.
 */

const EVENTS: Array<[NotificationSettingOutput['eventType'], string]> = [
  ['task.assigned', 'A task is assigned to me'],
  ['task.reminder', 'A task of mine is due soon or overdue'],
  ['task.escalated', 'A task is escalated to me or from me'],
  ['task.delegated', 'A task is delegated to me'],
  ['workflow.completed', 'A workflow I started is completed'],
  ['workflow.rejected', 'A workflow I started is rejected'],
];

const taskClosed = () => problem(409, 'TASK_CLOSED', 'This task is closed', 'The task was completed or cancelled.');

export const phase13Handlers: HttpHandler[] = [
  http.get('*/api/v1/notifications', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const all = (stateOf(c.world).notifications ?? []).filter((n) => n.userId === c.me.user.id);
    const url = new URL(request.url);
    const unread = url.searchParams.get('unread');
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const items = all
      .filter((n) => unread === null || String(!n.read) === unread)
      .slice(0, limit)
      .map(({ userId: _u, ...n }): NotificationOutput => n);
    return HttpResponse.json({ items, nextCursor: null, unreadCount: all.filter((n) => !n.read).length });
  }),
  http.post('*/api/v1/notifications/read-all', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    let updated = 0;
    for (const n of stateOf(c.world).notifications ?? [])
      if (n.userId === c.me.user.id && !n.read) {
        n.read = true;
        n.readAt = iso();
        updated += 1;
      }
    return HttpResponse.json({ updated, unreadCount: 0 });
  }),
  http.post('*/api/v1/notifications/:id/read', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const n = (stateOf(c.world).notifications ?? []).find(
      (x) => x.id === String(params.id) && x.userId === c.me.user.id,
    );
    if (!n) return problem(404, 'NOT_FOUND', 'Notification not found');
    if (!n.read) {
      n.read = true;
      n.readAt = iso();
    }
    const { userId: _u, ...out } = n;
    return HttpResponse.json(out);
  }),
  http.get('*/api/v1/me/notification-settings', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    return HttpResponse.json(settingsOf(c));
  }),
  http.put('*/api/v1/me/notification-settings', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const body = (await request.json().catch(() => ({}))) as {
      items?: Array<{ eventType: string; email: boolean }>;
    };
    const st = stateOf(c.world);
    const mine = ((st.notifSettings ??= {})[c.me.user.id] ??= {});
    for (const i of body.items ?? []) {
      if (!EVENTS.some(([k]) => k === i.eventType))
        return problem(400, 'VALIDATION_FAILED', 'Unknown event type', i.eventType);
      mine[i.eventType] = i.email;
    }
    return HttpResponse.json(settingsOf(c));
  }),

  http.post('*/api/v1/tasks/:id/delegate', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const w = st.tasks.find((x) => x.task.id === String(params.id));
    if (!w || !rightsFor(c.world, c.me, 'document', w.task.documentId).includes('readMeta'))
      return problem(404, 'NOT_FOUND', 'Task not found');
    const body = (await request.json().catch(() => ({}))) as { toUserId?: string; comment?: string };
    const admin = permissionsOf(c.world.dir, c.me).includes('admin.workflows');
    if (!admin && !w.candidates.includes(c.me.user.id))
      return problem(403, 'TASK_NOT_ELIGIBLE', 'You are not an assignee of this task');
    if (w.task.status !== 'open') return taskClosed();
    if (w.task.claimedBy && w.task.claimedBy.id !== c.me.user.id && !admin)
      return problem(409, 'TASK_CLAIMED', 'Claimed by someone else', 'Another person holds this task.');
    const target = c.world.dir.users.find((u) => u.user.id === body.toUserId);
    if (!target) return problem(400, 'VALIDATION_FAILED', 'Unknown user', 'toUserId does not match a user.');
    if (target.status !== 'active' || (w.task.assignee.type === 'user' && w.task.assignee.id === target.user.id))
      return problem(
        422,
        'DELEGATE_NOT_ELIGIBLE',
        'This user cannot take the task',
        `${target.user.displayName} is disabled or already holds the task.`,
      );
    const inst = st.instances.find((i) => i.id === w.task.instanceId)!;
    w.task.delegatedFrom = refOf(c.user);
    w.task.assignee = { type: 'user', id: target.user.id, displayName: target.user.displayName };
    w.task.claimedBy = null;
    w.task.rowVersion += 1;
    w.candidates = [target.user.id];
    event(inst, 'task_delegated', c.user, {
      stepKey: w.task.stepKey,
      stepName: w.stepName,
      taskId: w.task.id,
      taskTitle: w.task.title,
      comment: body.comment?.trim() || null,
    });
    notify(c.world, target.user.id, 'task.delegated', `Task delegated to you: ${w.task.title}`, body.comment?.trim() || w.task.documentName, w.task.id, w.task.documentId);
    return HttpResponse.json(view(c.world, w, c.me));
  }),

  http.post('*/api/v1/tasks/bulk-complete', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const st = stateOf(c.world);
    const body = (await request.json().catch(() => ({}))) as { taskIds?: string[]; outcome?: string; comment?: string };
    const ids = body.taskIds ?? [];
    if (ids.length < 1 || ids.length > 50 || !body.outcome)
      return problem(400, 'VALIDATION_FAILED', 'Invalid request', 'taskIds (1..50) and outcome are required.');
    const comment = body.comment?.trim() || null;
    const seen = new Set<string>();
    const results: BulkTaskResultOutput[] = ids.map((taskId) => {
      const fail = (code: string, message: string): BulkTaskResultOutput => ({ taskId, status: 'failed', code, message });
      if (seen.has(taskId)) return fail('VALIDATION_FAILED', 'Duplicate id in the request');
      seen.add(taskId);
      const w: WfTask | undefined = st.tasks.find((x) => x.task.id === taskId);
      if (!w || !rightsFor(c.world, c.me, 'document', w.task.documentId).includes('readMeta'))
        return fail('NOT_FOUND', 'Task not found');
      if (w.task.status !== 'open') return fail('TASK_CLOSED', 'The task was already completed or cancelled');
      if (!w.candidates.includes(c.me.user.id)) return fail('TASK_NOT_ELIGIBLE', 'You are not an assignee of this task');
      if (w.task.claimedBy && w.task.claimedBy.id !== c.me.user.id)
        return fail('TASK_CLAIMED', `Claimed by ${w.task.claimedBy.displayName ?? 'someone else'}`);
      const outcome = w.task.outcomes.find((o) => o.key === body.outcome);
      if (!outcome) return fail('VALIDATION_FAILED', `This task has no outcome "${body.outcome}"`);
      if (outcome.commentRequired && !comment) return fail('COMMENT_REQUIRED', `A comment is required for ${outcome.label}`);
      const inst = st.instances.find((i) => i.id === w.task.instanceId)!;
      const def = defOf(st, inst);
      Object.assign(w.task, {
        status: 'completed',
        outcome: outcome.key,
        comment,
        claimedBy: w.task.claimedBy ?? refOf(c.user),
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
      enter(c.world, st, inst, def, nextStep(stepDef.outcomes![outcome.key]!.next, fieldsOf(st, md.doc.id, md.doc.name)), c.user);
      return { taskId, status: 'completed', code: null, message: null };
    });
    const completed = results.filter((r) => r.status === 'completed').length;
    return HttpResponse.json({ results, completed, failed: results.length - completed });
  }),
];

function settingsOf(c: { world: Parameters<typeof stateOf>[0]; me: { user: { id: string } } }) {
  const mine = stateOf(c.world).notifSettings?.[c.me.user.id] ?? {};
  return {
    items: EVENTS.map(([eventType, label]) => ({ eventType, label, email: mine[eventType] ?? true })),
  };
}

