import type { Provider } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '@dms/core';
import { S3BlobStore, createS3Client, tenantKeys } from '@dms/storage';
import { HEALTH_INDICATORS, type HealthIndicator } from './health.controller.js';

/** A tenant id that no tenant has: its probe key never exists, so HEAD answers "missing" when S3 is up. */
const PROBE_TENANT = '00000000-0000-4000-8000-000000000000';

/**
 * S3 readiness (T0.90): HEAD of a key that does not exist in the primary bucket. Succeeds when the
 * object store answers (404, or 403 for the dms-app user without ListBucket); fails on a network
 * error or a missing bucket. The queue's readiness is reported by the worker's /healthz.
 */
export function s3Indicator(env: Env): HealthIndicator | null {
  if (!env.S3_ENDPOINT) return null;
  const store = new S3BlobStore({
    client: createS3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      accessKeyId: env.S3_ACCESS_KEY,
      secretAccessKey: env.S3_SECRET_KEY,
      extra: { maxAttempts: 1 },
    }),
    forbiddenMeansNotFound: true,
  });
  const key = tenantKeys(PROBE_TENANT).path('health-probe');
  return {
    name: 's3',
    check: async () => {
      await store.head({ bucket: env.S3_BUCKET_PRIMARY, key });
    },
  };
}

export const healthIndicatorsProvider: Provider = {
  provide: HEALTH_INDICATORS,
  useFactory: (env: Env): HealthIndicator[] => [s3Indicator(env)].filter((i): i is HealthIndicator => i !== null),
  inject: [ENV],
};
