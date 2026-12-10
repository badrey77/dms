/**
 * Phase 1 schema guarantees (T1.03, T1.06): audit_event is insert-only and partitioned, document_version is
 * immutable (except filling page_count once), one lock per document, the document ↔ version cycle commits.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, type Tx } from './db.js';
import { PlatformDb } from './platform/index.js';
import { cloneDatabase, createMigratedTemplate, dropDatabase, startPgServer, type PgServer } from './testing/pg-server.js';

let server: PgServer;
let template: string;
let dbName: string;
let db: Db;
const T = randomUUID();
const U = randomUUID();
const SHA = 'a'.repeat(64);

const tx = <R>(fn: (trx: Tx) => Promise<R>) => db.tx({ tenantId: T, userId: U }, fn);

beforeAll(async () => {
  server = await startPgServer();
  template = await createMigratedTemplate(server);
  dbName = await cloneDatabase(server, template);
  const platform = PlatformDb.connect({ connectionString: server.url('dms_platform', dbName), max: 1 });
  await platform.platformTx((trx) => trx.insertInto('tenant').values({ id: T, slug: 'schema-t', name: 'T', status: 'active' }).execute());
  await platform.destroy();
  db = Db.connect({ connectionString: server.url('dms_api', dbName), max: 3 });
  await tx(async (trx) => {
    await trx.insertInto('user').values({ tenant_id: T, id: U, oidc_issuer: 'i', oidc_subject: 's', display_name: 'U' }).execute();
    await trx.insertInto('acl').values({ tenant_id: T, id: U, name: null }).execute();
    await trx.insertInto('folder').values({ tenant_id: T, id: U, parent_id: null, name: 'Root', path: U.replaceAll('-', ''), acl_id: U }).execute();
    // document_version.original_blob_sha256 references file_blob (PIPE's 0012 FK).
    await trx
      .insertInto('file_blob')
      .values({ tenant_id: T, sha256: SHA, volume_id: '00000000-0000-7000-8000-00000000f002', storage_key: `tenants/${T}/sha256/aa/aa/${SHA}`, size_bytes: 1, mime: 'application/pdf', scan_status: 'clean' })
      .execute();
  });
}, 180_000);

afterAll(async () => {
  await db?.destroy();
  if (dbName) await dropDatabase(server, dbName);
  if (template) await dropDatabase(server, template);
  await server?.stop();
});

async function newDocument(trx: Tx): Promise<{ docId: string; versionId: string }> {
  const docId = randomUUID();
  const versionId = randomUUID();
  await trx
    .insertInto('document')
    .values({ tenant_id: T, id: docId, folder_id: U, name: 'd', status: 'captured', acl_id: U, created_by: U, current_version_id: versionId })
    .execute();
  await trx
    .insertInto('document_version')
    .values({ tenant_id: T, id: versionId, document_id: docId, version_no: 1, original_blob_sha256: SHA, source: 'ingest', created_by: U })
    .execute();
  return { docId, versionId };
}

describe('audit_event (D-11)', () => {
  it('accepts inserts into monthly partitions, rejects UPDATE and DELETE', async () => {
    const id = randomUUID();
    await tx((trx) =>
      trx.insertInto('audit_event').values({ tenant_id: T, id, actor_type: 'user', actor_id: U, action: 'document.viewed', resource_type: 'document' }).execute(),
    );
    const part = await tx((trx) => sql<{ p: string }>`select tableoid::regclass::text as p from audit_event where id = ${id}`.execute(trx));
    expect(part.rows[0]?.p).toMatch(/^audit_event_20\d\d_\d\d$/);
    await expect(tx((trx) => trx.updateTable('audit_event').set({ action: 'x.y' }).where('id', '=', id).execute())).rejects.toThrow(/permission denied/);
    await expect(tx((trx) => trx.deleteFrom('audit_event').where('id', '=', id).execute())).rejects.toThrow(/permission denied/);
  });

  it('rejects malformed actions', async () => {
    await expect(
      tx((trx) => trx.insertInto('audit_event').values({ tenant_id: T, id: randomUUID(), actor_type: 'user', action: 'Bad', resource_type: 'x' }).execute()),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('documents', () => {
  it('a document and its v1 commit together (deferred FK)', async () => {
    const { docId } = await tx(newDocument);
    const row = await tx((trx) => trx.selectFrom('document').select(['status', 'current_version_id']).where('id', '=', docId).executeTakeFirstOrThrow());
    expect(row.status).toBe('captured');
  });

  it('a document pointing at a missing version fails at commit', async () => {
    await expect(
      tx((trx) =>
        trx
          .insertInto('document')
          .values({ tenant_id: T, id: randomUUID(), folder_id: U, name: 'x', status: 'captured', acl_id: U, current_version_id: randomUUID() })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('versions are immutable; page_count can be filled once', async () => {
    const { versionId } = await tx(newDocument);
    await tx((trx) => trx.updateTable('document_version').set({ page_count: 3 }).where('id', '=', versionId).execute());
    await expect(tx((trx) => trx.updateTable('document_version').set({ page_count: 4 }).where('id', '=', versionId).execute())).rejects.toThrow(/immutable/);
    await expect(tx((trx) => trx.updateTable('document_version').set({ comment: 'x' }).where('id', '=', versionId).execute())).rejects.toThrow(/immutable/);
    await expect(tx((trx) => trx.deleteFrom('document_version').where('id', '=', versionId).execute())).rejects.toThrow(/immutable/);
  });

  it('one lock row per document', async () => {
    const { docId } = await tx(newDocument);
    const lock = () => ({ tenant_id: T, id: randomUUID(), document_id: docId, locked_by: U, expires_at: new Date(Date.now() + 60_000) });
    await tx((trx) => trx.insertInto('document_lock').values(lock()).execute());
    await expect(tx((trx) => trx.insertInto('document_lock').values(lock()).execute())).rejects.toThrow(/duplicate key/);
  });
});
