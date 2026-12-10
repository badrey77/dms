import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryJobQueue, defineQueue, type TenantTxRunner } from '@dms/queue';
import type { WorkerConfig } from './config.js';
import { HEARTBEAT_QUEUE } from './jobs/heartbeat.job.js';
import { JobRegistry } from './job-registry.js';
import { WorkerMetrics } from './ops/metrics.js';
import { OpsHttpService } from './ops/ops-http.service.js';
import { WorkerModule } from './worker.module.js';

const ACME = '0190a8e2-7c4b-7def-8abc-00000000000a';
const GLOBEX = '0190a8e2-7c4b-7def-8abc-00000000000b';

const config = (queues: string[] = []): WorkerConfig => ({
  databaseUrl: undefined,
  pgBossSchema: 'pgboss',
  httpHost: '127.0.0.1',
  httpPort: 0,
  queues,
});

describe('WorkerModule', () => {
  let app: INestApplicationContext | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function boot(queues: string[] = []) {
    const metrics = new WorkerMetrics({ defaultMetrics: false });
    const queue = new MemoryJobQueue(metrics);
    const opened: string[] = [];
    const runner: TenantTxRunner = {
      tx: async (ctx, fn) => {
        opened.push(ctx.tenantId);
        return fn({ tx: ctx.tenantId });
      },
    };
    app = await NestFactory.createApplicationContext(
      WorkerModule.forRoot({
        config: config(queues),
        queue,
        runner,
        metrics,
        tenants: { listActiveTenantIds: async () => [ACME, GLOBEX] },
      }),
      { logger: false },
    );
    const port = app.get(OpsHttpService).address?.port;
    return { app, queue, opened, port, registry: app.get(JobRegistry) };
  }

  it('starts the heartbeat cron and serves /healthz and /metrics', async () => {
    const { queue, port, registry } = await boot();
    expect(registry.registered).toContain(HEARTBEAT_QUEUE.name);
    expect(queue.scheduled(HEARTBEAT_QUEUE.name)).toEqual([{ cron: '* * * * *', envelope: expect.anything(), options: {} }]);
    await queue.fireSchedule(HEARTBEAT_QUEUE.name);
    await queue.drain();

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', checks: { queue: 'ok' } });

    const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    expect(metrics).toContain('dms_jobs_settled_total{queue="platform.heartbeat",outcome="completed"} 1');
    expect(metrics).toContain('dms_queue_depth{queue="platform.heartbeat",state="queued"} 0');
    expect(metrics).not.toContain(ACME);
  });

  it('runs tenant jobs in the tenant transaction and fans out tenant crons', async () => {
    const { queue, opened, registry } = await boot();
    const sweep = defineQueue<{ day: string }>('records.retention-sweep');
    const handled: string[] = [];
    await registry.tenant(sweep, async (job, trx) => {
      handled.push(`${job.tenantId}:${(trx as { tx: string }).tx}`);
    });
    await registry.tenantCron({ name: 'retention', cron: '0 2 * * *', target: sweep, payloadFor: () => ({ day: 'd' }) });
    await queue.fireSchedule('cron.retention');
    await queue.drain();
    expect(handled).toEqual([`${ACME}:${ACME}`, `${GLOBEX}:${GLOBEX}`]);
    expect(opened).toEqual([ACME, GLOBEX]);
  });

  it('WORKER_QUEUES restricts what this replica consumes', async () => {
    const { registry } = await boot(['ingest.scan']);
    await registry.tenant(defineQueue('ingest.scan'), async () => {});
    await registry.tenant(defineQueue('ingest.normalize'), async () => {});
    expect(registry.registered).toEqual(['ingest.scan']);
  });
});
