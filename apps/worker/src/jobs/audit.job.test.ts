import { describe, expect, it } from 'vitest';
import type { Env } from '@dms/config';
import type { AuditLogService, AuditSealService } from '@dms/core';
import type { Tx } from '@dms/db';
import type { ActiveTenantProvider, JobQueue } from '@dms/queue';
import { MemoryBlobStore, readAll, tenantKeys } from '@dms/storage';
import type { JobRegistry } from '../job-registry.js';
import { AuditJobs } from './audit.job.js';

const TENANT = '0190a6f0-0000-7000-8000-000000000001';

describe('audit.anchor (T2.07)', () => {
  it('seals, then writes the chain head to the audit archive under the tenant prefix', async () => {
    const store = new MemoryBlobStore();
    let sealed = 0;
    const seals = { seal: async () => ({ sealed: ++sealed, headSeq: 42, headHash: 'a'.repeat(64) }) } as unknown as AuditSealService;
    const jobs = new AuditJobs(
      {} as JobRegistry,
      seals,
      {} as AuditLogService,
      {} as JobQueue,
      {} as ActiveTenantProvider,
      { S3_BUCKET_AUDIT_ARCHIVE: 'dms-audit-archive' } as Env,
      store,
    );
    const r = await jobs.anchor({} as Tx, TENANT, '2026-12-11');
    expect(r).toEqual({ headSeq: 42, headHash: 'a'.repeat(64) });
    expect(sealed).toBe(1);
    const obj = await store.get({ bucket: 'dms-audit-archive', key: tenantKeys(TENANT).auditAnchor('2026-12-11.json') });
    const body = JSON.parse(Buffer.from(await readAll(obj.body)).toString('utf8'));
    expect(body).toMatchObject({ tenantId: TENANT, date: '2026-12-11', headSeq: 42, headHash: 'a'.repeat(64) });
  });
});
