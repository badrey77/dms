import { Injectable } from '@nestjs/common';
import type { Tx } from '@dms/db';
import { Notifier } from './notifier.js';

export interface NotifyTask {
  id: string;
  document_id: string;
  title: string;
}
export interface Recipient {
  type: 'user' | 'group' | 'role';
  id: string;
}

const MAX_RECIPIENTS = 100;
const taskLink = (id: string) => `/tasks/${id}`;

/** Who hears about what (T13.02): task assigned, reminder, escalated, delegated (to the new assignee), workflow done (to the starter). */
@Injectable()
export class WorkflowNotifier {
  constructor(private readonly notifier: Notifier) {}

  /** The users behind a user, group or role (capped; disabled users are dropped by the notifier). */
  async recipients(trx: Tx, p: Recipient): Promise<string[]> {
    if (p.type === 'user') return [p.id];
    const rows =
      p.type === 'group'
        ? await trx.selectFrom('group_member').select('user_id').where('group_id', '=', p.id).limit(MAX_RECIPIENTS).execute()
        : await trx.selectFrom('user_role').select('user_id').where('role_id', '=', p.id).limit(MAX_RECIPIENTS).execute();
    return rows.map((r) => r.user_id);
  }

  private async toAll(trx: Tx, to: Recipient[], skip: string | null, make: (userId: string) => Parameters<Notifier['notify']>[1]): Promise<void> {
    const seen = new Set<string>();
    for (const p of to) {
      for (const u of await this.recipients(trx, p)) {
        if (seen.has(u) || u === skip) continue;
        seen.add(u);
        await this.notifier.notify(trx, make(u));
      }
    }
  }

  assigned(trx: Tx, t: NotifyTask, to: Recipient, actorId: string | null): Promise<void> {
    return this.toAll(trx, [to], actorId, (userId) => ({
      userId,
      eventType: 'task.assigned',
      title: `Task assigned: ${t.title}`,
      body: 'A task is waiting for you.',
      link: taskLink(t.id),
      documentId: t.document_id,
      taskId: t.id,
    }));
  }

  reminder(trx: Tx, t: NotifyTask, to: Recipient, dueAt: Date | null, overdue: boolean): Promise<void> {
    return this.toAll(trx, [to], null, (userId) => ({
      userId,
      eventType: 'task.reminder',
      title: `${overdue ? 'Task overdue' : 'Task due soon'}: ${t.title}`,
      body: dueAt ? `Due ${dueAt.toISOString()}.` : null,
      link: taskLink(t.id),
      documentId: t.document_id,
      taskId: t.id,
    }));
  }

  /** The new assignee/target and the assignees who had it hear about the escalation. */
  escalated(trx: Tx, t: NotifyTask, to: Recipient[]): Promise<void> {
    return this.toAll(trx, to, null, (userId) => ({
      userId,
      eventType: 'task.escalated',
      title: `Task escalated: ${t.title}`,
      body: 'The task is overdue and was escalated.',
      link: taskLink(t.id),
      documentId: t.document_id,
      taskId: t.id,
    }));
  }

  delegated(trx: Tx, t: NotifyTask, toUserId: string, byName: string | null, comment: string | null): Promise<void> {
    return this.toAll(trx, [{ type: 'user', id: toUserId }], null, (userId) => ({
      userId,
      eventType: 'task.delegated',
      title: `Task delegated to you: ${t.title}`,
      body: `${byName ?? 'Someone'} delegated this task to you.${comment ? ` ${comment}` : ''}`,
      link: taskLink(t.id),
      documentId: t.document_id,
      taskId: t.id,
    }));
  }

  /** The user who started the run hears about its end. */
  workflowDone(trx: Tx, starterId: string | null, documentId: string, workflowName: string, docName: string, result: 'approved' | 'rejected'): Promise<void> {
    if (!starterId) return Promise.resolve();
    return this.toAll(trx, [{ type: 'user', id: starterId }], null, (userId) => ({
      userId,
      eventType: result === 'approved' ? 'workflow.completed' : 'workflow.rejected',
      title: result === 'approved' ? `Workflow completed: ${docName}` : `Workflow rejected: ${docName}`,
      body: `${workflowName} ended ${result}.`,
      link: `/documents/${documentId}`,
      documentId,
    }));
  }
}
