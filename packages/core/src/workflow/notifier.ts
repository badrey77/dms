import { Injectable } from '@nestjs/common';
import { newId, type NotificationEventType } from '@dms/contracts';
import { NotificationCreated } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { OutboxService } from '../platform/outbox.service.js';

export interface NotifyInput {
  userId: string;
  eventType: NotificationEventType;
  title: string;
  body?: string | null;
  /** Deep link inside the app, e.g. `/tasks/<id>`. */
  link?: string | null;
  documentId?: string | null;
  taskId?: string | null;
}

/**
 * The notification port (T13.02). `notify` runs in the caller's transaction: it writes the in-app row (the bell) and, when the
 * user wants email for this event type and has an address, marks the row `email_status = pending` and emits
 * `notification.created`; the worker's `notifications` consumer sends the mail (Mailer, Mailpit in dev) and the realtime
 * consumer pushes `notification.created` to the user's stream. Returns the notification id, or null when the user is unknown or disabled.
 */
export abstract class Notifier {
  abstract notify(trx: Tx, input: NotifyInput): Promise<string | null>;
}

@Injectable()
export class DbNotifier extends Notifier {
  constructor(private readonly outbox: OutboxService) {
    super();
  }

  override async notify(trx: Tx, i: NotifyInput): Promise<string | null> {
    const user = await trx.selectFrom('user').select(['email', 'status']).where('id', '=', i.userId).executeTakeFirst();
    if (!user || user.status !== 'active') return null;
    const pref = await trx.selectFrom('notification_setting').select('email').where('user_id', '=', i.userId).where('event_type', '=', i.eventType).executeTakeFirst();
    const email = (pref?.email ?? true) && !!user.email;
    const id = newId();
    await trx
      .insertInto('notification')
      .values({
        tenant_id: sql<string>`app_current_tenant()`,
        id,
        user_id: i.userId,
        event_type: i.eventType,
        title: i.title.slice(0, 300),
        body: i.body ?? null,
        link: i.link ?? null,
        document_id: i.documentId ?? null,
        task_id: i.taskId ?? null,
        email_status: email ? 'pending' : 'none',
      })
      .execute();
    await this.outbox.emit(trx, NotificationCreated, {
      aggregateId: id,
      ...(i.documentId ? { documentId: i.documentId } : {}),
      payload: { notificationId: id, userId: i.userId, eventType: i.eventType, email },
    });
    return id;
  }
}
