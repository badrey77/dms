/**
 * Records management, pure part (Phase 14, D-25): retention periods, the effective-schedule resolution
 * (document > nearest folder > template), the retention clock, and the per-action guards that explain
 * *why* an action is refused (legal hold, record) as codes the UI translates.
 */

export const RETENTION_TRIGGERS = ['created', 'filed', 'declared', 'event'] as const;
export type RetentionTrigger = (typeof RETENTION_TRIGGERS)[number];

export const RETENTION_ACTIONS = ['destroy', 'review', 'transfer'] as const;
export type RetentionAction = (typeof RETENTION_ACTIONS)[number];

export const RETENTION_TARGET_TYPES = ['template', 'folder', 'document'] as const;
export type RetentionTargetType = (typeof RETENTION_TARGET_TYPES)[number];

export interface RetentionPeriod {
  years: number;
  months: number;
  days: number;
}

const PERIOD_RE = /^P(?:(\d{1,3})Y)?(?:(\d{1,4})M)?(?:(\d{1,5})D)?$/;

/** `P7Y`, `P1Y6M`, `P90D`. Only years, months and days (no weeks, no time part). Null when invalid or zero. */
export function parsePeriod(text: string): RetentionPeriod | null {
  const m = PERIOD_RE.exec(text);
  if (!m || text === 'P') return null;
  const p = { years: Number(m[1] ?? 0), months: Number(m[2] ?? 0), days: Number(m[3] ?? 0) };
  return p.years + p.months + p.days > 0 ? p : null;
}

export function formatPeriod(p: RetentionPeriod): string {
  return `P${p.years ? `${p.years}Y` : ''}${p.months ? `${p.months}M` : ''}${p.days ? `${p.days}D` : ''}`;
}

/** UTC calendar addition; a day-of-month that does not exist in the target month is clamped (Jan 31 + 1M = Feb 28/29). */
export function addPeriod(start: Date, p: RetentionPeriod): Date {
  const d = new Date(start.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCFullYear(d.getUTCFullYear() + p.years);
  d.setUTCMonth(d.getUTCMonth() + p.months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  d.setUTCDate(d.getUTCDate() + p.days);
  return d;
}

export type RetentionSource = 'document' | 'folder' | 'template';

export interface ResolvedSchedule {
  scheduleId: string;
  source: RetentionSource;
  /** The document, folder or template the assignment sits on. */
  sourceId: string;
}

export interface RetentionInputs {
  documentId: string;
  /** Schedule assigned directly to the document. */
  documentScheduleId: string | null;
  /** The document's folder first, then its parents up to the root; `scheduleId` null when nothing is assigned there. */
  folderChain: readonly { folderId: string; scheduleId: string | null }[];
  templateId: string | null;
  /** `template.default_retention_schedule_id`. */
  templateScheduleId: string | null;
}

/** document > nearest folder (the document's own folder before its ancestors) > template; null when nothing applies. */
export function resolveRetention(i: RetentionInputs): ResolvedSchedule | null {
  if (i.documentScheduleId) return { scheduleId: i.documentScheduleId, source: 'document', sourceId: i.documentId };
  for (const f of i.folderChain) if (f.scheduleId) return { scheduleId: f.scheduleId, source: 'folder', sourceId: f.folderId };
  if (i.templateId && i.templateScheduleId) return { scheduleId: i.templateScheduleId, source: 'template', sourceId: i.templateId };
  return null;
}

export interface ClockInputs {
  trigger: RetentionTrigger;
  period: RetentionPeriod;
  createdAt: Date;
  filedAt: Date | null;
  declaredAt: Date | null;
  /** The `event` trigger is a stub: the date of the triggering event, once somebody recorded it. */
  eventAt?: Date | null;
}

/** The retention start and the date the disposition falls due; null while the trigger has not happened yet. */
export function computeRetentionClock(i: ClockInputs): { startAt: Date; dueAt: Date } | null {
  const start = i.trigger === 'created' ? i.createdAt : i.trigger === 'filed' ? i.filedAt : i.trigger === 'declared' ? i.declaredAt : (i.eventAt ?? null);
  return start ? { startAt: start, dueAt: addPeriod(start, i.period) } : null;
}

// ---- guards with reasons ----

export interface HoldRef {
  id: string;
  name: string;
}

/** Why an action is refused. The UI translates the code; `holds` carries the hold names. */
export type ActionReason = { code: 'LEGAL_HOLD_ACTIVE'; holds: HoldRef[] } | { code: 'RECORD_FROZEN' } | { code: 'DISPOSED' };

export const GUARDED_ACTIONS = ['delete', 'checkOut', 'checkIn', 'editContent', 'editMetadata', 'redact', 'restoreVersion'] as const;
export type GuardedAction = (typeof GUARDED_ACTIONS)[number];

export interface GuardInputs {
  isRecord: boolean;
  /** Status `disposed` (Phase 15): the content is destroyed, every action is disabled with `DISPOSED`. */
  disposed?: boolean;
  holds: readonly HoldRef[];
}

/**
 * Lifecycle guards of the records rules, independent of the caller's rights (those are in `rights`):
 * - legal hold: the document cannot be deleted (trashed); everything else keeps working;
 * - record (declared; status retained or later): its content and metadata are frozen and it cannot be deleted.
 * Returns the reason, or null when the action is not blocked by these rules.
 */
export function actionBlock(action: GuardedAction, g: GuardInputs): ActionReason | null {
  if (g.disposed) return { code: 'DISPOSED' };
  if (action === 'delete' && g.holds.length > 0) return { code: 'LEGAL_HOLD_ACTIVE', holds: [...g.holds] };
  if (g.isRecord) return { code: 'RECORD_FROZEN' };
  return null;
}

export function actionStates(g: GuardInputs): Record<GuardedAction, { allowed: boolean; reason: ActionReason | null }> {
  const out = {} as Record<GuardedAction, { allowed: boolean; reason: ActionReason | null }>;
  for (const a of GUARDED_ACTIONS) {
    const reason = actionBlock(a, g);
    out[a] = { allowed: reason === null, reason };
  }
  return out;
}
