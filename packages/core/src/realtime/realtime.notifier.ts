import { Injectable } from '@nestjs/common';
import type { EventEnvelope } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { documentPlacement, folderPlacement } from '../repository/placement.js';

/** One Postgres channel for every tenant; the payload carries the tenant id (D-37). */
export const REALTIME_CHANNEL = 'dms_realtime';

/** Event types the `realtime` outbox consumer subscribes to (T8.01). */
export const REALTIME_INGEST_EVENTS = ['ingest.stage_changed', 'ingest.completed', 'ingest.failed'] as const;
export const REALTIME_DOCUMENT_EVENTS = [
  'document.captured',
  'document.filed',
  'document.activated',
  'document.processing_started',
  'document.processing_failed',
  'document.review_required',
  'document.trashed',
  'document.restored',
  'document.renamed',
  'document.moved',
  'document.version_created',
  'document.locked',
  'document.unlocked',
  'document.record_declared',
  'document.disposed',
  'document.metadata_updated',
  'document.template_changed',
  'document.tags_changed',
] as const;
export const REALTIME_FOLDER_EVENTS = ['folder.created', 'folder.renamed', 'folder.moved', 'folder.trashed', 'folder.restored'] as const;
/** Redaction progress (Phase 11) reaches the document's readers as `document.changed` (type `redaction.*`): the client re-reads the redactions. */
export const REALTIME_REDACTION_EVENTS = ['redaction.requested', 'redaction.started', 'redaction.applied', 'redaction.failed'] as const;
export const REALTIME_REVIEW_EVENTS = ['review.updated'] as const;
export const REALTIME_BATCH_EVENTS = ['batch.updated'] as const;
/** Workflow runs reach the document's readers as `document.changed` (type `workflow.*`); tasks reach their assignees as `task.updated` (Phase 12). */
export const REALTIME_WORKFLOW_EVENTS = ['workflow.started', 'workflow.completed', 'workflow.cancelled'] as const;
export const REALTIME_TASK_EVENTS = ['task.created', 'task.claimed', 'task.released', 'task.completed', 'task.cancelled', 'task.commented', 'task.reminded', 'task.overdue', 'task.escalated', 'task.reassigned', 'task.delegated'] as const;
/** Notifications reach their user as `notification.created` (Phase 13). */
export const REALTIME_NOTIFICATION_EVENTS = ['notification.created'] as const;
export const REALTIME_EVENT_TYPES: readonly string[] = [...REALTIME_INGEST_EVENTS, ...REALTIME_DOCUMENT_EVENTS, ...REALTIME_REDACTION_EVENTS, ...REALTIME_FOLDER_EVENTS, ...REALTIME_REVIEW_EVENTS, ...REALTIME_BATCH_EVENTS, ...REALTIME_WORKFLOW_EVENTS, ...REALTIME_TASK_EVENTS, ...REALTIME_NOTIFICATION_EVENTS];

/** What travels on the channel: ids only (NOTIFY payloads are limited to 8000 bytes). */
export type RealtimeNotice =
  | { t: string; k: 'ingest'; e: 'stage_changed' | 'completed' | 'failed'; j: string; u: string; s?: string; st?: string; d?: string | null }
  | { t: string; k: 'document'; e: string; d: string; a: string; f: string[] }
  | { t: string; k: 'batch'; e: 'updated'; b: string; u: string; st: string }
  | { t: string; k: 'review'; e: string; r: string; d: string; a: string; st: string }
  | { t: string; k: 'task'; e: string; i: string; d: string; a: string; at: 'user' | 'group' | 'role'; ai: string; c: string | null; st: string; pt?: 'user' | 'group' | 'role'; pi?: string }
  | { t: string; k: 'notification'; u: string; n: string }
  | { t: string; k: 'folder'; e: string; f: string; a: string; p: string[] };

const uuid = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : null);

/**
 * `realtime` consumer (worker): turns an outbox event into one `NOTIFY dms_realtime` (delivered on commit) carrying the
 * ids and the ACL the API replicas need to decide, per connection, who may see it. It reads at most one row.
 */
@Injectable()
export class RealtimeNotifier {
  async handle(trx: Tx, env: EventEnvelope): Promise<void> {
    const notice = await this.notice(trx, env);
    if (!notice) return;
    await sql`select pg_notify(${REALTIME_CHANNEL}, ${JSON.stringify(notice)})`.execute(trx);
  }

  async notice(trx: Tx, env: EventEnvelope): Promise<RealtimeNotice | null> {
    const t = env.tenantId;
    if (!t) return null;
    const p = (env.payload ?? {}) as Record<string, unknown>;
    if (env.type.startsWith('ingest.')) {
      const jobId = uuid(p.jobId);
      if (!jobId) return null;
      const job = await trx.selectFrom('ingest_job').select('created_by').where('id', '=', jobId).executeTakeFirst();
      if (!job) return null;
      const kind = env.type.slice('ingest.'.length) as 'stage_changed' | 'completed' | 'failed';
      return {
        t,
        k: 'ingest',
        e: kind,
        j: jobId,
        u: job.created_by,
        ...(typeof p.stage === 'string' ? { s: p.stage } : {}),
        ...(typeof p.status === 'string' ? { st: p.status } : {}),
        d: uuid(p.documentId),
      };
    }
    if (env.type === 'batch.updated') {
      const batchId = uuid(p.batchId);
      if (!batchId) return null;
      const batch = await trx.selectFrom('ingest_batch').select('created_by').where('id', '=', batchId).executeTakeFirst();
      if (!batch) return null;
      return { t, k: 'batch', e: 'updated', b: batchId, u: batch.created_by, st: typeof p.status === 'string' ? p.status : 'running' };
    }
    if (env.type === 'review.updated') {
      const reviewItemId = uuid(p.reviewItemId);
      const id = uuid(p.documentId);
      if (!reviewItemId || !id) return null;
      const doc = await documentPlacement(trx, id);
      if (!doc) return null;
      return { t, k: 'review', e: typeof p.kind === 'string' ? p.kind : 'updated', r: reviewItemId, d: id, a: doc.aclId, st: typeof p.status === 'string' ? p.status : 'open' };
    }
    if (env.type === 'notification.created') {
      const n = uuid(p.notificationId);
      const u = uuid(p.userId);
      return n && u ? { t, k: 'notification', u, n } : null;
    }
    if (env.type.startsWith('task.')) {
      const taskId = uuid(p.taskId);
      const id = uuid(p.documentId);
      const assignee = uuid(p.assigneeId);
      if (!taskId || !id || !assignee || (p.assigneeType !== 'user' && p.assigneeType !== 'group' && p.assigneeType !== 'role')) return null;
      const doc = await documentPlacement(trx, id);
      if (!doc) return null;
      const prev = uuid(p.previousAssigneeId);
      const prevType = p.previousAssigneeType === 'user' || p.previousAssigneeType === 'group' || p.previousAssigneeType === 'role' ? p.previousAssigneeType : null;
      return {
        t,
        k: 'task',
        e: env.type.slice('task.'.length),
        i: taskId,
        d: id,
        a: doc.aclId,
        at: p.assigneeType,
        ai: assignee,
        c: uuid(p.claimedBy),
        st: typeof p.status === 'string' ? p.status : 'open',
        ...(prev && prevType ? { pt: prevType, pi: prev } : {}),
      };
    }
    if (env.type.startsWith('document.') || env.type.startsWith('redaction.') || env.type.startsWith('workflow.')) {
      const id = uuid(p.documentId);
      if (!id) return null;
      const doc = await documentPlacement(trx, id);
      if (!doc) return null;
      const folders = new Set<string>([doc.folderId]);
      for (const k of ['folderId', 'fromFolderId', 'toFolderId']) {
        const v = uuid(p[k]);
        if (v) folders.add(v);
      }
      return { t, k: 'document', e: env.type, d: id, a: doc.aclId, f: [...folders] };
    }
    if (env.type.startsWith('folder.')) {
      const id = uuid(p.folderId);
      if (!id) return null;
      const folder = await folderPlacement(trx, id);
      if (!folder) return null;
      const parents = new Set<string>();
      for (const v of [folder.parentId, uuid(p.parentId), uuid(p.fromParentId), uuid(p.toParentId), uuid(p.targetFolderId)]) if (v) parents.add(v);
      return { t, k: 'folder', e: env.type, f: id, a: folder.aclId, p: [...parents] };
    }
    return null;
  }
}
