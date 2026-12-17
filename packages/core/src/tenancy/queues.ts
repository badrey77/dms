import { defineQueue } from '@dms/queue';

export interface ProvisionJobPayload {
  tenantId: string;
}

/** Async provisioning of a tenant (T7.02). Retries with backoff; the final failure marks the tenant `failed`. */
export const PROVISION_RETRY_LIMIT = 4;
export const PLATFORM_PROVISION = defineQueue<ProvisionJobPayload>('platform.provision', {
  platform: true,
  retryLimit: PROVISION_RETRY_LIMIT,
  retryDelay: 5,
  retryBackoff: true,
  expireInSeconds: 300,
});

/** Daily usage metering and billing webhook (T7.05). */
export const PLATFORM_METER_USAGE = defineQueue<{ day?: string }>('platform.meter_usage', { platform: true, retryLimit: 2, expireInSeconds: 600 });
