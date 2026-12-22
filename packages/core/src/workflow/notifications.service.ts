import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { tenantOrigins } from '@dms/config';
import {
  NOTIFICATION_EVENT_TYPES,
  decodeCursor,
  encodeCursor,
  type ListNotificationsQuery,
  type Notification,
  type NotificationPage,
  type NotificationSettings,
  type ReadAllNotificationsResponse,
  type UpdateNotificationSettingsRequest,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { Mailer } from '../tenancy/mailer.js';
import { TenantDirectory } from '../tenancy/tenant-directory.service.js';

const Cursor = z.object({ c: z.string(), id: z.uuid() });

const EVENT_LABELS: Record<(typeof NOTIFICATION_EVENT_TYPES)[number], string> = {
  'task.assigned': 'A task is assigned to me',
  'task.reminder': 'A task is due soon or overdue',
  'task.escalated': 'A task is escalated',
  'task.delegated': 'A task is delegated to me',
  'workflow.completed': 'A workflow I started is completed',
  'workflow.rejected': 'A workflow I started is rejected',
};

interface Row {
  id: string;
  event_type: string;
  title: string;
  body: string | null;
  link: string | null;
  document_id: string | null;
  task_id: string | null;
  read_at: Date | null;
  created_at: Date;
  created_text: string;
}

const toDto = (r: Row): Notification => ({
  id: r.id,
  eventType: r.event_type as Notification['eventType'],
  title: r.title,
  body: r.body,
  link: r.link,
  documentId: r.document_id,
  taskId: r.task_id,
  read: r.read_at !== null,
  readAt: r.read_at ? r.read_at.toISOString() : null,
  createdAt: r.created_at.toISOString(),
});

/** The signed-in user's notifications (T13.02): list with the unread count, mark read, read all, per-event email settings. */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
  ) {}

  async list(q: ListNotificationsQuery): Promise<NotificationPage> {
    const me = this.ctx.requirePrincipal();
    const cursor = q.cursor ? decodeCursor(q.cursor, Cursor) : null;
    return this.db.read(async (trx) => {
      let sel = trx
        .selectFrom('notification')
        .select(['id', 'event_type', 'title', 'body', 'link', 'document_id', 'task_id', 'read_at', 'created_at', sql<string>`created_at::text`.as('created_text')])
        .where('user_id', '=', me.userId)
        .where('in_app', '=', true);
      if (q.unread === true) sel = sel.where('read_at', 'is', null);
      if (q.unread === false) sel = sel.where('read_at', 'is not', null);
      if (cursor) sel = sel.where(sql<boolean>`(created_at, id) < (${cursor.c}::timestamptz, ${cursor.id}::uuid)`);
      const rows = (await sel.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.limit + 1).execute()) as Row[];
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toDto),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_text, id: last.id }) : null,
        unreadCount: await this.unread(trx, me.userId),
      };
    });
  }

  private async unread(trx: Tx, userId: string): Promise<number> {
    const r = await trx.selectFrom('notification').select((eb) => eb.fn.countAll<string>().as('n')).where('user_id', '=', userId).where('in_app', '=', true).where('read_at', 'is', null).executeTakeFirstOrThrow();
    return Number(r.n);
  }

  async markRead(id: string): Promise<Notification> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await trx.updateTable('notification').set({ read_at: sql<Date>`coalesce(read_at, now())` }).where('id', '=', id).where('user_id', '=', me.userId).execute();
      const r = (await trx
        .selectFrom('notification')
        .select(['id', 'event_type', 'title', 'body', 'link', 'document_id', 'task_id', 'read_at', 'created_at', sql<string>`created_at::text`.as('created_text')])
        .where('id', '=', id)
        .where('user_id', '=', me.userId)
        .executeTakeFirst()) as Row | undefined;
      if (!r) throw new AppError('NOT_FOUND', 'Notification not found');
      return toDto(r);
    });
  }

  async readAll(): Promise<ReadAllNotificationsResponse> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const r = await trx.updateTable('notification').set({ read_at: sql<Date>`now()` }).where('user_id', '=', me.userId).where('read_at', 'is', null).executeTakeFirst();
      return { updated: Number(r.numUpdatedRows), unreadCount: await this.unread(trx, me.userId) };
    });
  }

  async settings(): Promise<NotificationSettings> {
    const me = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => this.settingsIn(trx, me.userId));
  }

  private async settingsIn(trx: Tx, userId: string): Promise<NotificationSettings> {
    const rows = await trx.selectFrom('notification_setting').select(['event_type', 'email']).where('user_id', '=', userId).execute();
    const byType = new Map(rows.map((r) => [r.event_type, r.email]));
    return { items: NOTIFICATION_EVENT_TYPES.map((eventType) => ({ eventType, label: EVENT_LABELS[eventType], email: byType.get(eventType) ?? true })) };
  }

  async updateSettings(input: UpdateNotificationSettingsRequest): Promise<NotificationSettings> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      for (const i of input.items) {
        await trx
          .insertInto('notification_setting')
          .values({ tenant_id: sql<string>`app_current_tenant()`, user_id: me.userId, event_type: i.eventType, email: i.email })
          .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'event_type']).doUpdateSet({ email: i.email, updated_at: sql<Date>`now()` }))
          .execute();
      }
      return this.settingsIn(trx, me.userId);
    });
  }
}

/** The email channel (T13.02): called by the worker's `notifications` consumer for each `notification.created` that wants mail. */
@Injectable()
export class NotificationMailer {
  constructor(
    private readonly mailer: Mailer,
    private readonly tenants: TenantDirectory,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Sends the mail of a pending notification and stamps it. Idempotent: only `pending` rows are sent. A send error propagates (the job retries). */
  async deliver(trx: Tx, notificationId: string, tenantId: string): Promise<'sent' | 'skipped'> {
    const n = await trx
      .selectFrom('notification as n')
      .innerJoin('user as u', (j) => j.onRef('u.id', '=', 'n.user_id').onRef('u.tenant_id', '=', 'n.tenant_id'))
      .select(['n.id', 'n.title', 'n.body', 'n.link', 'n.email_status', 'u.email', 'u.display_name'])
      .where('n.id', '=', notificationId)
      .forUpdate('n')
      .executeTakeFirst();
    if (!n || n.email_status !== 'pending') return 'skipped';
    if (!n.email) {
      await trx.updateTable('notification').set({ email_status: 'none' }).where('id', '=', notificationId).execute();
      return 'skipped';
    }
    const tenant = await this.tenants.byId(tenantId);
    const origin = tenant ? (tenantOrigins(this.env, tenant.slug)[0] ?? '') : '';
    const url = n.link ? `${origin}${n.link}` : origin;
    const text = [`Hello ${n.display_name},`, '', n.title, n.body ?? '', url ? `\nOpen it: ${url}` : ''].filter((l, i) => i < 3 || l).join('\n');
    const html = `<p>Hello ${esc(n.display_name)},</p><p><strong>${esc(n.title)}</strong></p>${n.body ? `<p>${esc(n.body)}</p>` : ''}${url ? `<p><a href="${esc(url)}">Open it in the DMS</a></p>` : ''}`;
    await this.mailer.send({ to: n.email, subject: n.title, text, html });
    await trx.updateTable('notification').set({ email_status: 'sent', emailed_at: sql<Date>`now()` }).where('id', '=', notificationId).execute();
    return 'sent';
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
