/**
 * Outbox relay + consumers (T5.01) on a real Postgres with pg-boss: cross-tenant claim as dms_relay, jobs sent in the
 * relay's transaction, consumers in the event's tenant, processed_event dedupe, NOTIFY wake-up, rollback safety,
 * pruning.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FolderCreated, createEvent, type EventEnvelope } from '@dms/contracts/events';
import { Db, sql } from '@dms/db';
import { RelayDb } from '@dms/db/relay';
import { PgBossJobQueue } from '@dms/queue';
import { createTestDatabase, createTestTenant, stopTestDatabases, TestIssuer, type TestDatabase, type TestTenant } from '@dms/testing';
import { OutboxRelay, OutboxWriter, consumerQueue, isProcessed, markProcessed, pruneProcessed, type ConsumerJob } from './index.js';

let db: TestDatabase;
let issuer: TestIssuer;
let acme: TestTenant;
let globex: TestTenant;
let relayDb: RelayDb;
let workerDb: Db;
let queue: PgBossJobQueue;
let relay: OutboxRelay;
const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string) =>
    createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY });
  acme = await mk('acme');
  globex = await mk('globex');
  relayDb = RelayDb.connect({ connectionString: db.url('dms_relay') });
  workerDb = Db.connect({ connectionString: db.url('dms_worker') });
  queue = PgBossJobQueue.fromConnection({ connectionString: db.url('dms_worker'), createSchema: false, supervise: false });
  await queue.start();
  relay = new OutboxRelay(relayDb, queue, () => [
    { name: 'search', types: ['folder.created'] },
    { name: 'audit-mirror', types: '*' },
  ]);
  await relay.ensureQueues();
  // Publish whatever tenant provisioning wrote.
  await relay.drain();
});

afterAll(async () => {
  await queue?.stop({ graceful: false });
  await relayDb?.destroy();
  await workerDb?.destroy();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

function folderEvent(t: TestTenant, name: string): EventEnvelope {
  return createEvent(FolderCreated, { tenantId: t.id, actor: { type: 'system', id: null }, aggregateId: t.rootFolderId, payload: { folderId: t.rootFolderId, parentId: null, name, rowVersion: 1 } });
}

async function write(t: TestTenant, env: EventEnvelope, outcome: 'commit' | 'rollback' = 'commit'): Promise<void> {
  await t
    .withTenant(async (trx) => {
      await new OutboxWriter().write(trx, env);
      if (outcome === 'rollback') throw new Error('rollback');
    })
    .catch((e: Error) => {
      if (e.message !== 'rollback') throw e;
    });
}

async function jobsFor(queueName: string): Promise<{ tenant: string; eventId: string }[]> {
  const c = new pg.Client({ connectionString: db.url('dms_worker') });
  await c.connect();
  try {
    const r = await c.query<{ data: { tenantId: string; payload: ConsumerJob } }>(`select data from pgboss.job where name = $1`, [queueName]);
    return r.rows.map((x) => ({ tenant: x.data.tenantId, eventId: x.data.payload.eventId }));
  } finally {
    await c.end();
  }
}

describe('OutboxRelay (T5.01)', () => {
  it('publishes every tenant in one pass, one job per subscribed consumer, tenant from the event', async () => {
    const a = folderEvent(acme, 'A');
    const g = folderEvent(globex, 'G');
    await write(acme, a);
    await write(globex, g);
    const r = await relay.drain();
    expect(r.claimed).toBe(2);
    expect(r.sent).toBe(4);
    const search = await jobsFor('consumer.search');
    expect(search).toEqual(expect.arrayContaining([{ tenant: acme.id, eventId: a.eventId }, { tenant: globex.id, eventId: g.eventId }]));
    const published = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['published_at']).where('id', '=', a.eventId).executeTakeFirstOrThrow());
    expect(published.published_at).not.toBeNull();
    expect((await relay.drain()).claimed).toBe(0);
  });

  it('never publishes a rolled-back event', async () => {
    const e = folderEvent(acme, 'never');
    await write(acme, e, 'rollback');
    expect((await relay.drain()).claimed).toBe(0);
    expect((await jobsFor('consumer.search')).some((j) => j.eventId === e.eventId)).toBe(false);
  });

  it('wakes on NOTIFY dms_outbox at commit', async () => {
    let woke = 0;
    const stop = await workerDb.listen('dms_outbox', () => (woke += 1));
    await write(acme, folderEvent(acme, 'notify'));
    for (let i = 0; i < 50 && !woke; i++) await new Promise((r) => setTimeout(r, 50));
    await stop();
    expect(woke).toBeGreaterThan(0);
    await relay.drain();
  });

  it('delivers to a worker in the event tenant; redelivery is deduped by processed_event', async () => {
    const e = folderEvent(globex, 'consumed');
    await write(globex, e);
    const seen: { tenant: string | null; applied: boolean }[] = [];
    await queue.work(
      consumerQueue('search'),
      async (job) => {
        if (job.payload.eventId !== e.eventId) return;
        const applied = await workerDb.tx({ tenantId: job.tenantId! }, (trx) => markProcessed(trx, 'search', job.payload.envelope));
        seen.push({ tenant: job.tenantId, applied });
      },
      { pollingIntervalSeconds: 0.5 },
    );
    await relay.drain();
    for (let i = 0; i < 100 && !seen.length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(seen).toEqual([{ tenant: globex.id, applied: true }]);
    // A second delivery of the same event is a no-op for the consumer.
    expect(await workerDb.tx({ tenantId: globex.id }, (trx) => markProcessed(trx, 'search', e))).toBe(false);
    expect(await workerDb.tx({ tenantId: globex.id }, (trx) => isProcessed(trx, 'search', e.eventId))).toBe(true);
    // processed_event is tenant-owned: acme does not see globex's row.
    expect(await workerDb.tx({ tenantId: acme.id }, (trx) => isProcessed(trx, 'search', e.eventId))).toBe(false);
  });

  it('dms_worker cannot mark outbox rows published (only the relay role can)', async () => {
    await expect(workerDb.tx({ tenantId: acme.id }, (trx) => sql`update outbox_event set published_at = now()`.execute(trx))).rejects.toThrow(/permission denied/);
  });

  it('prunes published rows and old processed_event rows', async () => {
    const c = new pg.Client({ connectionString: db.server.url('postgres', db.name) });
    await c.connect();
    await c.query(`update outbox_event set published_at = now() - interval '8 days' where published_at is not null`);
    await c.query(`update processed_event set processed_at = now() - interval '8 days'`);
    await c.end();
    expect(await relay.prune(7)).toBeGreaterThan(0);
    expect(await workerDb.tx({ tenantId: globex.id }, (trx) => pruneProcessed(trx, 7))).toBe(1);
    expect(await relay.lagSeconds()).toBe(0);
  });
});
