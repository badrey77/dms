/** Tenancy events (CORE, Phase 7). `tenant.provisioned` lives in registry.ts (Phase 0). */
import { z } from 'zod';
import { defineEvent } from './define.js';

export const TenantSuspended = defineEvent({
  type: 'tenant.suspended',
  version: 1,
  aggregateType: 'tenant',
  payload: z.object({ tenantId: z.uuid(), slug: z.string(), reason: z.string() }),
});

export const TenantReactivated = defineEvent({
  type: 'tenant.reactivated',
  version: 1,
  aggregateType: 'tenant',
  payload: z.object({ tenantId: z.uuid(), slug: z.string() }),
});

/** A quota reached 80% (once per metric and period); goes to the tenant admins (D-38). */
export const TenantQuotaWarning = defineEvent({
  type: 'tenant.quota_warning',
  version: 1,
  aggregateType: 'tenant',
  payload: z.object({ metric: z.string(), used: z.number(), limit: z.number(), ratio: z.number() }),
});

/** The body of the signed billing webhook (T7.05), one per tenant and day. */
export const TenantUsageReported = defineEvent({
  type: 'tenant.usage_reported',
  version: 1,
  aggregateType: 'tenant',
  payload: z.object({
    tenantId: z.uuid(),
    slug: z.string(),
    plan: z.string(),
    day: z.string(),
    storageBytes: z.number(),
    documents: z.number(),
    users: z.number(),
    activeUsers: z.number(),
    ocrPages: z.number(),
    ingestJobs: z.number(),
    apiCalls: z.number(),
  }),
});

export const TENANCY_EVENTS = [TenantSuspended, TenantReactivated, TenantQuotaWarning, TenantUsageReported] as const;
