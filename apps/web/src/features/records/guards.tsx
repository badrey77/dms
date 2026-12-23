import type { ActionReasonOutput, DispositionReasonOutput, DocumentActionsOutput, HoldRefOutput } from '@dms/api-client';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';

/** The lifecycle guards of a document (Phase 14): `actions.<a>` = `{allowed, reason}`, independent of the ACL rights. */
export type GuardAction = keyof DocumentActionsOutput;

export interface GuardSource {
  actions?: { [K in GuardAction]?: { allowed: boolean; reason?: ActionReasonOutput | null } };
  legalHold?: boolean;
  holds?: HoldRefOutput[];
  isRecord?: boolean;
}

/** "Under legal hold: Case 2026-17" / "Record: content frozen": codes and parameters from the server, text from the locale. */
export function reasonText(t: TFunction, language: string, reason: ActionReasonOutput | null | undefined): string | null {
  if (!reason) return null;
  if (reason.code === 'RECORD_FROZEN') return t('records.reason.RECORD_FROZEN');
  if (reason.code === 'DISPOSED') return t('records.reason.DISPOSED');
  const names = new Intl.ListFormat(intlLocale(language), { style: 'long', type: 'conjunction' }).format(reason.holds.map((h) => h.name));
  return t('records.reason.LEGAL_HOLD_ACTIVE', { names, count: reason.holds.length });
}

/** The translated reason an action is blocked for (null = allowed). Several items: the first reason found. */
export function useGuard() {
  const { t, i18n } = useTranslation();
  return (items: GuardSource | readonly GuardSource[] | null | undefined, action: GuardAction): string | null => {
    const list = !items ? [] : Array.isArray(items) ? (items as readonly GuardSource[]) : [items as GuardSource];
    for (const item of list) {
      const state = item.actions?.[action];
      if (state && !state.allowed) return reasonText(t, i18n.language, state.reason) ?? t('records.reason.BLOCKED');
    }
    return null;
  };
}

/** Why a document is excluded from, skipped by or failed in a disposition: codes and parameters from the server, text from the locale. */
export function dispositionReasonText(t: TFunction, language: string, reason: DispositionReasonOutput | null | undefined): string | null {
  if (!reason) return null;
  if (reason.code === 'LEGAL_HOLD_ACTIVE') return reasonText(t, language, reason);
  if (reason.code === 'IN_BATCH') return t('records.disp.reason.IN_BATCH', { code: reason.batch.code });
  if (reason.code === 'NOT_ELIGIBLE') return t('records.disp.reason.NOT_ELIGIBLE', { status: reason.status });
  if (reason.code === 'ERROR') return t('records.disp.reason.ERROR', { message: reason.message });
  return t(`records.disp.reason.${reason.code}`);
}
