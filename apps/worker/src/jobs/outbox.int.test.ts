/**
 * Live search indexing (T5.01/T5.02) end to end on Postgres + pg-boss: a rename in the repository's transaction →
 * outbox row → NOTIFY → relay (dms_relay) → `consumer.search` job → SearchIndexer in the tenant → searchable.
 * The brief's bar: a rename is searchable within 5 s.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEvent, DocumentRenamed } from '@dms/contracts/events';
import type { ContentService, RenditionService } from '@dms/core';
import { SearchIndexer } from '@dms/core';
import { Db, sql, type Tx } from '@dms/db';
import { RelayDb } from '@dms/db/relay';
import { OUTBOX_CHANNEL, OutboxRelay, OutboxWriter, markProcessed, type ConsumerJob } from '@dms/events';
import { PgBossJobQueue, registerTenantWorker } from '@dms/queue';
import { PgSearchProvider } from '@dms/search';
import type { BlobStore } from '@dms/storage';
import { createTestDatabase, createTestTenant, stopTestDatabases, TestIssuer, type TestDatabase, type TestTenant } from '@dms/testing';
import { CONSUMERS, SEARCH_CONSUMER } from './outbox.job.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';

let db: TestDatabase;
let issuer: TestIssuer;
let acme: TestTenant;
let workerDb: Db;
let relayDb: RelayDb;
let queue: PgBossJobQueue;
let relay: OutboxRelay;
let unlisten: () => Promise<void>;
const provider = new PgSearchProvider();
// No page text in this test: content lookups return nothing.
const indexer = new SearchIndexer(provider, { pages: async () => [] } as unknown as ContentService, {} as RenditionService, {} as BlobStore);
const docId = randomUUID();
let userId: string;
let aclId: string;
let running = false;

async function wake(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await relay.drain();
  } finally {
    running = false;
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY });
  workerDb = Db.connect({ connectionString: db.url('dms_worker') });
  relayDb = RelayDb.connect({ connectionString: db.url('dms_relay') });
  queue = PgBossJobQueue.fromConnection({ connectionString: db.url('dms_worker'), createSchema: false, supervise: false });
  await queue.start();
  relay = new OutboxRelay(relayDb, queue, () => CONSUMERS);
  await relay.ensureQueues();
  await relay.drain();
  // The same handler as OutboxJobs registers.
  await registerTenantWorker<ConsumerJob>(
    queue,
    workerDb,
    SEARCH_CONSUMER,
    async (job, trx) => {
      if (!(await markProcessed(trx as Tx, 'search', job.payload.envelope))) return;
      await indexer.handle(trx as Tx, job.payload.envelope);
    },
    { pollingIntervalSeconds: 0.5 },
  );
  unlisten = await workerDb.listen(OUTBOX_CHANNEL, () => void wake());
  await acme.withTenant(async (trx) => {
    userId = randomUUID();
    await trx.insertInto('user').values({ tenant_id: acme.id, id: userId, display_name: 'Alice', email: 'alice@acme.test', oidc_issuer: 'test', oidc_subject: 'alice' }).execute();
    aclId = (await trx.selectFrom('folder').select('acl_id').where('id', '=', acme.rootFolderId).executeTakeFirstOrThrow()).acl_id;
    await trx
      .insertInto('document')
      .values({ tenant_id: acme.id, id: docId, folder_id: acme.rootFolderId, acl_id: aclId, name: 'Scan 0001', status: 'active', created_by: userId })
      .execute();
    await indexer.indexDocument(trx, docId);
  });
}, 180_000);

afterAll(async () => {
  await unlisten?.();
  await queue?.stop({ graceful: false });
  await relayDb?.destroy();
  await workerDb?.destroy();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

const find = (word: string) =>
  acme.withTenant((trx) =>
    provider.search(trx, {
      pred: { k: 'text', scope: 'all', mode: 'word', value: word },
      visibility: { readableAclIds: [aclId], userId, seesCapture: false },
      rank: [],
      fuzzy: [],
      sort: 'name',
      offset: 0,
      limit: 10,
      facets: false,
    }),
  );

describe('live search indexing (T5.01/T5.02)', () => {
  it('a rename is searchable within 5 s', async () => {
    expect((await find('quarterly')).total).toBe(0);
    const started = Date.now();
    await acme.withTenant(async (trx) => {
      await trx.updateTable('document').set({ name: 'Quarterly report', row_version: sql<number>`row_version + 1` }).where('id', '=', docId).execute();
      await new OutboxWriter().write(
        trx,
        createEvent(DocumentRenamed, {
          tenantId: acme.id,
          actor: { type: 'user', id: userId },
          aggregateId: docId,
          documentId: docId,
          payload: { documentId: docId, name: 'Quarterly report', oldName: 'Scan 0001', rowVersion: 2 },
        }),
      );
    });
    let total = 0;
    while (Date.now() - started < 5_000) {
      total = (await find('quarterly')).total;
      if (total) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const elapsed = Date.now() - started;
    expect(total).toBe(1);
    expect(elapsed).toBeLessThan(5_000);
    expect((await find('scan')).total).toBe(0);
    const processed = await acme.withTenant((trx) => trx.selectFrom('processed_event').select('event_type').where('consumer', '=', 'search').execute());
    expect(processed.map((p) => p.event_type)).toContain('document.renamed');
  });
});
