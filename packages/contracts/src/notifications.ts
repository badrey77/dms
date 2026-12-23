/**
 * Notifications and the dev clock (Phase 13, T13.01-T13.02). See docs/planning/phase13-interfaces.md.
 *
 *   GET  /api/v1/notifications?unread&limit&cursor        -> NotificationPage (own notifications, unread count)
 *   POST /api/v1/notifications/{id}/read                  -> Notification
 *   POST /api/v1/notifications/read-all                   -> {updated, unreadCount}
 *   GET|PUT /api/v1/me/notification-settings              -> NotificationSettings
 *   POST /api/v1/dev/clock                                (only with DEV_CLOCK=1; absent otherwise)
 */
import { z } from 'zod';

const Uuid = z.string().uuid();
const Iso = z.string();

/** Events that notify (T13.02). `workflow.rejected` and `workflow.completed` go to whoever started the run. */
export const NOTIFICATION_EVENT_TYPES = ['task.assigned', 'task.reminder', 'task.escalated', 'task.delegated', 'workflow.completed', 'workflow.rejected'] as const;
export const NotificationEventType = z.enum(NOTIFICATION_EVENT_TYPES);
export type NotificationEventType = z.infer<typeof NotificationEventType>;

export const Notification = z
  .object({
    id: Uuid,
    eventType: NotificationEventType,
    title: z.string(),
    body: z.string().nullable(),
    link: z.string().nullable().describe('Deep link inside the app, e.g. /tasks/{id} or /documents/{id}'),
    documentId: Uuid.nullable(),
    taskId: Uuid.nullable(),
    read: z.boolean(),
    readAt: Iso.nullable(),
    createdAt: Iso,
  })
  .meta({ id: 'Notification' });
export type Notification = z.infer<typeof Notification>;

export const ListNotificationsQuery = z.object({
  unread: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().max(512).optional(),
});
export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuery>;

export const NotificationPage = z
  .object({ items: z.array(Notification), nextCursor: z.string().nullable(), unreadCount: z.number().int().describe('All unread notifications of the user, regardless of the filter') })
  .meta({ id: 'NotificationPage' });
export type NotificationPage = z.infer<typeof NotificationPage>;

export const NotificationIdParam = z.object({ id: Uuid });
export const ReadAllNotificationsResponse = z.object({ updated: z.number().int(), unreadCount: z.number().int() }).meta({ id: 'ReadAllNotificationsResponse' });
export type ReadAllNotificationsResponse = z.infer<typeof ReadAllNotificationsResponse>;

export const NotificationSetting = z.object({ eventType: NotificationEventType, label: z.string(), email: z.boolean() }).meta({ id: 'NotificationSetting' });
export const NotificationSettings = z.object({ items: z.array(NotificationSetting) }).meta({ id: 'NotificationSettings' });
export type NotificationSettings = z.infer<typeof NotificationSettings>;
export const UpdateNotificationSettingsRequest = z
  .object({ items: z.array(z.object({ eventType: NotificationEventType, email: z.boolean() })).min(1).max(20) })
  .meta({ id: 'UpdateNotificationSettingsRequest' });
export type UpdateNotificationSettingsRequest = z.infer<typeof UpdateNotificationSettingsRequest>;

// ---- dev clock ----

/** `offset` "+3d", "-2h", "+90m" is relative to the real time (setting it twice does not add up); `reset` returns to real time. */
export const DevClockRequest = z
  .object({ offset: z.string().regex(/^[+-]\d{1,4}[ydhm]$/, 'Use +3d, -2h, +90m or +8y').optional(), reset: z.boolean().optional() })
  .refine((v) => (v.offset !== undefined) !== (v.reset === true), { message: 'Give either offset or reset' })
  .meta({ id: 'DevClockRequest' });
export type DevClockRequest = z.infer<typeof DevClockRequest>;

export const SlaEvaluation = z.object({ reminded: z.number().int(), overdue: z.number().int(), escalated: z.number().int() }).meta({ id: 'SlaEvaluation' });
export type SlaEvaluation = z.infer<typeof SlaEvaluation>;
export const DevClockResponse = z
  .object({ offsetMs: z.number().int(), now: Iso, realNow: Iso, evaluated: SlaEvaluation.describe('What the immediate SLA evaluation did') })
  .meta({ id: 'DevClockResponse' });
export type DevClockResponse = z.infer<typeof DevClockResponse>;

/** Parses "+3d" into milliseconds. */
export function parseClockOffset(v: string): number {
  const m = /^([+-])(\d{1,4})([ydhm])$/.exec(v);
  if (!m) throw new Error(`Bad offset ${v}`);
  // A year is 365.25 days (Phase 15: `pnpm demo:clock +8y` moves past a 7-year retention period).
  const unit = m[3] === 'y' ? 31_557_600_000 : m[3] === 'd' ? 86_400_000 : m[3] === 'h' ? 3_600_000 : 60_000;
  return (m[1] === '-' ? -1 : 1) * Number(m[2]) * unit;
}
