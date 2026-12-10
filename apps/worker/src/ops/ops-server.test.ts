import { Registry } from 'prom-client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { close, createOpsServer, listen } from './ops-server.js';

describe('ops server', () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await close(server);
  });

  async function start(checks: Record<string, () => Promise<void>>) {
    server = createOpsServer({ checks, registry: new Registry(), checkTimeoutMs: 100 });
    const { port } = await listen(server, 0, '127.0.0.1');
    return `http://127.0.0.1:${port}`;
  }

  it('reports 503 with the failing check', async () => {
    const base = await start({
      queue: async () => {},
      db: async () => {
        throw new Error('down');
      },
      slow: () => new Promise(() => {}),
    });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'error',
      checks: { queue: 'ok', db: 'error: down', slow: 'error: timeout' },
    });
  });

  it('404 for unknown paths, 405 for writes', async () => {
    const base = await start({});
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});
