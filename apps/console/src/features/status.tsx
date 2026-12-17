import type { PlatformTenantStatus } from '@dms/api-client';
import { StatusPill, type PillTone } from '@dms/ui';

const TONE: Record<PlatformTenantStatus, PillTone> = {
  provisioning: 'pipeline',
  active: 'success',
  suspended: 'warning',
  failed: 'danger',
  deleting: 'neutral',
  deleted: 'neutral',
};

const LABEL: Record<PlatformTenantStatus, string> = {
  provisioning: 'Provisioning',
  active: 'Active',
  suspended: 'Suspended',
  failed: 'Failed',
  deleting: 'Deleting',
  deleted: 'Deleted',
};

export const statusLabel = (s: PlatformTenantStatus) => LABEL[s];

export function TenantStatusPill({ status }: { status: PlatformTenantStatus }) {
  return <StatusPill tone={TONE[status]}>{LABEL[status]}</StatusPill>;
}
