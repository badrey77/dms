import { describe, expect, it, vi } from 'vitest';
import { PermanentJobError, TenantContextError } from './envelope.js';
import { fanOutToTenants, registerTenantCron } from './fan-out.js';
import { MemoryJobQueue } from './memory-job-queue.js';
import { defineQueue } from './queue-definition.js';
import { registerPlatformWorker, registerTenantWorker, type TenantTxRunner } from './tenant-tx.js';

const ACME = '0190a8e2-7c4b-7def-8abc-00000000000a';
const GLOBEX = '0190a8e2-7c4b-7def-8abc-00000000000b';
const USER = '0190a8e2-7c4b-7def-8abc-0000000000ff';

/** Records every tx opened; the "trx" is a token carrying the context. */
function fakeRunner() {
  const opened: { tenantId: string; userId?: string }[] = [];
  const runner: TenantTxRunner = {
    tx: async (ctx, fn) => {
      opened.push(ctx);
      return fn({ trxFor: ctx.tenantId });
    },
  };
  return { runner, opened };
}

describe('tenant worker wrapper', () => {
  it('runs each job inside runner.tx with the job tenant and user', async () => {
    const q = new MemoryJobQueue();
    const def = defineQueue<{ docId: string }>('ingest.scan');
    await q.createQueue(def);
    const { runner, opened } = fakeRunner();
    const seen: unknown[] = [];
    await registerTenantWorker(q, runner, def, async (job, trx) => {
      seen.push({ tenant: job.tenantId, payload: job.payload, trx });
    });

    await q.send(def, { docId: 'd1' }, { tenantId: ACME, userId: USER });
    await q.send(def, { docId: 'd2' }, { tenantId: GLOBEX });
    await q.drain();

    expect(opened).toEqual([{ tenantId: ACME, userId: USER }, { tenantId: GLOBEX }]);
    expect(seen).toEqual([
      { tenant: ACME, payload: { docId: 'd1' }, trx: { trxFor: ACME } },
      { tenant: GLOBEX, payload: { docId: 'd2' }, trx: { trxFor: GLOBEX } },
    ]);
  });

  it('send without tenantId is refused on tenant queues', async () => {
    const q = new MemoryJobQueue();
    const def = defineQueue('ingest.scan');
    await q.createQueue(def);
    await expect(q.send(def, {})).rejects.toBeInstanceOf(TenantContextError);
  });

  it('tx-aware send: follow-up job is enqueued with the handler transaction', async () => {
    const q = new MemoryJobQueue();
    const scan = defineQueue<{ n: number }>('ingest.scan');
    const register = defineQueue<{ n: number }>('ingest.register');
    await q.createQueue(scan);
    await q.createQueue(register);
    const { runner } = fakeRunner();
    await registerTenantWorker(q, runner, scan, async (job, trx) => {
      await q.send(register, job.payload, { tenantId: job.tenantId, tx: trx });
    });
    await q.send(scan, { n: 1 }, { tenantId: ACME });
    await q.drain();
    expect(q.jobsOf('ingest.register')).toMatchObject([{ tx: { trxFor: ACME }, data: { tenantId: ACME } }]);
  });

  it('retries ordinary errors, dead-letters permanent ones without retry', async () => {
    const q = new MemoryJobQueue();
    const dlq = defineQueue('ingest.dlq');
    const def = defineQueue<{ kind: string }>('ingest.scan', { retryLimit: 2, deadLetter: 'ingest.dlq' });
    await q.createQueue(dlq);
    await q.createQueue(def);
    const { runner } = fakeRunner();
    const calls = vi.fn();
    await registerTenantWorker(q, runner, def, async (job) => {
      calls(job.payload.kind, job.retryCount);
      if (job.payload.kind === 'flaky') throw new Error('S3 503');
      throw new PermanentJobError('malware', 'MALWARE');
    });
    await q.send(def, { kind: 'flaky' }, { tenantId: ACME });
    await q.send(def, { kind: 'malware' }, { tenantId: ACME });
    await q.drain();
    expect(calls.mock.calls.filter(([k]) => k === 'flaky').map(([, n]) => n)).toEqual([0, 1, 2]);
    expect(calls.mock.calls.filter(([k]) => k === 'malware')).toEqual([['malware', 0]]);
    expect(q.jobsOf('ingest.scan').map((j) => j.state)).toEqual(['failed', 'failed']);
    expect(q.jobsOf('ingest.dlq')).toHaveLength(2);
    expect(q.jobsOf('ingest.scan')[1]?.output).toMatchObject({ name: 'PermanentJobError', code: 'MALWARE' });
  });

  it('platform and tenant wrappers refuse the wrong kind of queue', async () => {
    const q = new MemoryJobQueue();
    const { runner } = fakeRunner();
    const p = defineQueue('platform.metering', { platform: true });
    const t = defineQueue('ingest.scan');
    await q.createQueue(p);
    await q.createQueue(t);
    expect(() => registerTenantWorker(q, runner, p, async () => {})).toThrow(TenantContextError);
    expect(() => registerPlatformWorker(q, t, async () => {})).toThrow(TenantContextError);
    await expect(q.schedule(t, '* * * * *', {})).rejects.toBeInstanceOf(TenantContextError);
  });
});

describe('platform cron fan-out', () => {
  it('sends one job per active tenant with a per-tenant singleton', async () => {
    const q = new MemoryJobQueue();
    const target = defineQueue<{ day: string }>('records.retention-sweep');
    await q.createQueue(target);
    const tenants = { listActiveTenantIds: async () => [ACME, GLOBEX] };
    const first = await fanOutToTenants(q, tenants, { target, payloadFor: () => ({ day: '2026-12-10' }) });
    expect(first).toMatchObject({ tenants: 2, sent: 2, deduplicated: 0, failed: [] });
    const second = await fanOutToTenants(q, tenants, { target, payloadFor: () => ({ day: '2026-12-10' }) });
    expect(second).toMatchObject({ sent: 0, deduplicated: 2 });
    expect(q.jobsOf(target.name).map((j) => j.singletonKey)).toEqual([
      `${ACME}:records.retention-sweep`,
      `${GLOBEX}:records.retention-sweep`,
    ]);
  });

  it('one bad tenant does not block the others', async () => {
    const q = new MemoryJobQueue();
    const target = defineQueue<{ x: number }>('content.gc');
    await q.createQueue(target);
    const res = await fanOutToTenants(
      q,
      { listActiveTenantIds: async () => ['not-a-uuid', ACME] },
      { target, payloadFor: () => ({ x: 1 }) },
    );
    expect(res.sent).toBe(1);
    expect(res.failed.map((f) => f.tenantId)).toEqual(['not-a-uuid']);
  });

  it('registerTenantCron wires schedule -> platform trigger -> per-tenant jobs in tenant tx', async () => {
    const q = new MemoryJobQueue();
    const target = defineQueue<{ reason: string }>('repository.lock-expiry');
    const { runner, opened } = fakeRunner();
    const handled: string[] = [];
    const trigger = await registerTenantCron(
      q,
      { listActiveTenantIds: async () => [ACME, GLOBEX] },
      { name: 'lock-expiry', cron: '*/5 * * * *', target, payloadFor: () => ({ reason: 'cron' }) },
    );
    await registerTenantWorker(q, runner, target, async (job) => {
      handled.push(job.tenantId);
    });
    expect(trigger.name).toBe('cron.lock-expiry');
    expect(q.scheduled('cron.lock-expiry')).toMatchObject([{ cron: '*/5 * * * *' }]);
    await q.fireSchedule('cron.lock-expiry');
    await q.drain();
    expect(handled).toEqual([ACME, GLOBEX]);
    expect(opened.map((o) => o.tenantId)).toEqual([ACME, GLOBEX]);
  });
});
