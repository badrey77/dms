import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { defineQueue, type JobHandler, type JobQueue, type SendOptions } from '@dms/queue';
import { FAIR_DEFER_SECONDS, JobRegistry } from './job-registry.js';

const FLOODER = '0190a8e2-7c4b-7def-8abc-00000000000a';
const SMALL = '0190a8e2-7c4b-7def-8abc-00000000000b';
const HEAVY = defineQueue<{ n: number }>('ingest.normalize');

describe('JobRegistry fair share (T7.21)', () => {
  it('a tenant flooding a heavy queue does not starve another tenant', async () => {
    let work!: JobHandler<{ n: number }>;
    const sent: { tenantId: string | undefined; startAfter: unknown }[] = [];
    const queue = {
      start: async () => {},
      stop: async () => {},
      createQueue: async () => {},
      work: async (_d: unknown, h: JobHandler<{ n: number }>) => {
        work = h;
        return 'w';
      },
      send: async (_d: unknown, _p: unknown, o: SendOptions = {}) => {
        sent.push({ tenantId: o.tenantId, startAfter: o.startAfter });
        return 'id';
      },
    } as unknown as JobQueue;
    const caps: Record<string, number> = { [FLOODER]: 1, [SMALL]: 2 };
    const registry = new JobRegistry(
      queue,
      {} as never,
      { listActiveTenantIds: async () => [], ingestConcurrency: async (t) => caps[t] ?? null },
      { databaseUrl: undefined, pgBossSchema: 'pgboss', httpHost: '', httpPort: 0, queues: [] },
    );
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await registry.tenantManaged(
      HEAVY,
      async (job) => {
        ran.push(`${job.tenantId}:${job.payload.n}`);
        if (job.tenantId === FLOODER && job.payload.n === 1) await gate;
      },
      { fairShare: true },
    );
    await registry.onApplicationBootstrap();
    const job = (tenantId: string, n: number) =>
      work({ id: `j${n}`, queue: HEAVY.name, payload: { n }, tenantId, retryCount: 0, signal: new AbortController().signal } as never);

    const first = job(FLOODER, 1); // holds the flooder's only slot
    await new Promise((r) => setTimeout(r, 10));
    await job(FLOODER, 2); // over its cap: deferred, not run, slot not blocked
    await job(SMALL, 3); // other tenant still runs while the flooder is saturated
    expect(ran).toEqual([`${FLOODER}:1`, `${SMALL}:3`]);
    expect(sent).toEqual([{ tenantId: FLOODER, startAfter: FAIR_DEFER_SECONDS }]);

    release();
    await first;
    await job(FLOODER, 4); // slot freed
    expect(ran).toContain(`${FLOODER}:4`);
  });
});
