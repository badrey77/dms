import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PgBoss } from 'pg-boss';
import { PermanentJobError } from '../envelope.js';
import { PgBossJobQueue } from '../pg-boss-job-queue.js';
import { defineQueue } from '../queue-definition.js';
import { registerPlatformWorker, registerTenantWorker, type TenantTxRunner } from '../tenant-tx.js';

export const ACME = '0190a8e2-7c4b-7def-8abc-00000000000a';
export const GLOBEX = '0190a8e2-7c4b-7def-8abc-00000000000b';

export interface PgBossHarness {
  boss: PgBoss;
  /** Runs `fn` inside a real DB transaction and commits or rolls back. `tx` has `executeSql`. */
  inTx(fn: (tx: unknown) => Promise<void>, outcome: 'commit' | 'rollback'): Promise<void>;
  close(): Promise<void>;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting for condition');
}

/** Behaviour of `PgBossJobQueue` against a real pg-boss schema (PGlite or Postgres). */
export function pgBossScenarios(name: string, setup: () => Promise<PgBossHarness>): void {
  describe(`PgBossJobQueue on ${name}`, () => {
    let h: PgBossHarness;
    let queue: PgBossJobQueue;
    const opened: { tenantId: string; userId?: string }[] = [];
    const runner: TenantTxRunner = {
      tx: async (ctx, fn) => {
        opened.push(ctx);
        return fn({ fake: ctx.tenantId });
      },
    };

    beforeAll(async () => {
      h = await setup();
      queue = new PgBossJobQueue({ boss: h.boss });
      await queue.start();
    }, 180_000);

    afterAll(async () => {
      await queue?.stop({ graceful: false, timeoutMs: 2_000 });
      await h?.close();
    });

    it('delivers tenant jobs inside runner.tx with the envelope tenant', async () => {
      const def = defineQueue<{ n: number }>('it.tenant');
      await queue.createQueue(def);
      await queue.createQueue(def); // idempotent
      const seen: { tenantId: string; n: number }[] = [];
      await registerTenantWorker(
        queue,
        runner,
        def,
        async (job) => {
          seen.push({ tenantId: job.tenantId, n: job.payload.n });
        },
        { pollingIntervalSeconds: 0.5, perTenantConcurrency: 2 },
      );
      await queue.send(def, { n: 1 }, { tenantId: ACME });
      await queue.send(def, { n: 2 }, { tenantId: GLOBEX });
      await waitFor(() => seen.length === 2);
      expect(seen.sort((a, b) => a.n - b.n)).toEqual([
        { tenantId: ACME, n: 1 },
        { tenantId: GLOBEX, n: 2 },
      ]);
      expect(opened.map((o) => o.tenantId).sort()).toEqual([ACME, GLOBEX]);
    });

    it('transactional send: rolled back with the caller transaction, kept on commit', async () => {
      const def = defineQueue<{ n: number }>('it.tx');
      await queue.createQueue(def);
      let rolledBackId: string | null = null;
      await h.inTx(async (tx) => {
        rolledBackId = await queue.send(def, { n: 1 }, { tenantId: ACME, tx });
      }, 'rollback');
      let committedId: string | null = null;
      await h.inTx(async (tx) => {
        committedId = await queue.send(def, { n: 2 }, { tenantId: ACME, tx });
      }, 'commit');
      expect(rolledBackId).toBeTruthy();
      expect(await h.boss.findJobs(def.name, { id: rolledBackId as unknown as string })).toHaveLength(0);
      const kept = await h.boss.findJobs(def.name, { id: committedId as unknown as string });
      expect(kept).toHaveLength(1);
      expect(kept[0]?.data).toEqual({ v: 1, tenantId: ACME, payload: { n: 2 } });
    });

    it('per-tenant singleton keys', async () => {
      const def = defineQueue<{ n: number }>('it.singleton');
      await queue.createQueue(def);
      const a1 = await queue.send(def, { n: 1 }, { tenantId: ACME, singletonKey: 'sweep', singletonSeconds: 60 });
      const a2 = await queue.send(def, { n: 2 }, { tenantId: ACME, singletonKey: 'sweep', singletonSeconds: 60 });
      const g1 = await queue.send(def, { n: 3 }, { tenantId: GLOBEX, singletonKey: 'sweep', singletonSeconds: 60 });
      expect(a1).toBeTruthy();
      expect(a2).toBeNull();
      expect(g1).toBeTruthy();
    });

    it('permanent errors skip retries and land in the dead-letter queue', async () => {
      const dlq = defineQueue('it.dlq');
      const def = defineQueue<{ n: number }>('it.permanent', { retryLimit: 3, retryDelay: 1, deadLetter: 'it.dlq' });
      await queue.createQueue(dlq);
      await queue.createQueue(def);
      let attempts = 0;
      const dead: unknown[] = [];
      await registerTenantWorker(
        queue,
        runner,
        def,
        async () => {
          attempts += 1;
          throw new PermanentJobError('unsupported type', 'UNSUPPORTED');
        },
        { pollingIntervalSeconds: 0.5 },
      );
      await registerTenantWorker(queue, runner, dlq, async (job) => void dead.push(job.payload), {
        pollingIntervalSeconds: 0.5,
      });
      await queue.send(def, { n: 9 }, { tenantId: ACME });
      await waitFor(() => dead.length === 1);
      expect(attempts).toBe(1);
      expect(dead).toEqual([{ n: 9 }]);
    });

    it('platform queues: scheduled with a null-tenant envelope', async () => {
      const def = defineQueue('it.platform-cron', { platform: true });
      await queue.createQueue(def);
      await queue.schedule(def, '0 3 * * *', {}, { tz: 'UTC' });
      const schedules = await h.boss.getSchedules(def.name);
      expect(schedules).toHaveLength(1);
      expect(schedules[0]?.data).toEqual({ v: 1, tenantId: null, payload: {} });
      const ran: unknown[] = [];
      await registerPlatformWorker(queue, def, async (job) => void ran.push(job.tenantId), {
        pollingIntervalSeconds: 0.5,
      });
      await queue.send(def, {});
      await waitFor(() => ran.length === 1);
      expect(ran).toEqual([null]);
      expect((await queue.stats()).map((s) => s.name)).toContain('it.platform-cron');
    });
  });
}
