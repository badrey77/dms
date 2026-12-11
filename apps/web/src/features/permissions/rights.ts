import { PRESET_NAMES, RIGHT_NAMES, presetOf, type Principal, type Right } from '@dms/api-client';
import type { RightsMatrixRow } from '@dms/ui';
import type { TFunction } from 'i18next';

const GROUP: Record<Right, 'read' | 'edit' | 'manage'> = {
  readMeta: 'read',
  readContent: 'read',
  download: 'read',
  annotate: 'edit',
  editMeta: 'edit',
  editContent: 'edit',
  create: 'edit',
  delete: 'manage',
  manageAcl: 'manage',
  viewUnredacted: 'manage',
  redact: 'manage',
  startWorkflow: 'manage',
  manageRecords: 'manage',
};

/** The 13 rights as RightsMatrix rows, grouped Read / Edit / Manage. */
export function rightRows(t: TFunction): RightsMatrixRow[] {
  return RIGHT_NAMES.map((id) => ({
    id,
    label: t(`rights.names.${id}`),
    description: t(`rights.help.${id}`),
    group: t(`rights.groups.${GROUP[id]}`),
  }));
}

/** "Reader" / "Custom". */
export function presetLabel(rights: readonly string[], t: TFunction): string {
  const p = presetOf(rights);
  return p ? t(`rights.presets.${p}`) : t('rights.presets.custom');
}

export const presetOptions = (t: TFunction) => PRESET_NAMES.map((id) => ({ id, label: t(`rights.presets.${id}`) }));

export const principalKey = (p: Pick<Principal, 'type' | 'id'>) => `${p.type}:${p.type === 'everyone' ? '' : (p.id ?? '')}`;

/** "Bob Brown" / "finance (group)" / "Auditor (role)" / "Everyone". */
export function principalLabel(p: Principal, t: TFunction): string {
  if (p.type === 'user' || p.type === 'everyone') return p.type === 'everyone' ? t('permissions.everyone') : p.displayName;
  return t(`permissions.principal.${p.type}`, { name: p.displayName });
}

/** Comma-separated right names, for summaries. */
export function rightsSummary(rights: readonly string[], t: TFunction): string {
  return rights.length === 0 ? t('rights.none') : rights.map((r) => t(`rights.names.${r}`)).join(', ');
}
