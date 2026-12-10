/**
 * T0.12 RLS framework: coverage of the real schema, and tenant isolation proven on scratch tables built
 * with create_tenant_table_policy() exactly like every product migration does.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, type Tx } from './db.js';
import { sql } from 'kysely';
import { PlatformDb } from './platform/index.js';
import { checkRlsCoverage } from './testing/rls-coverage.js';
import { cloneDatabase, createMigratedTemplate, dropDatabase, startPgServer, type PgServer } from './testing/pg-server.js';

let server: PgServer;
let template: string;
let dbName: string;
let db: Db;
let platform: PlatformDb;
const A = randomUUID();
const B = randomUUID();

async function asOwner(query: string, params: unknown[] = []): Promise<pg.QueryResult> {
  const c = new pg.Client({ connectionString: server.url('dms_owner', dbName) });
  await c.connect();
  try {
    return await c.query(query, params);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  server = await startPgServer();
  template = await createMigratedTemplate(server);
  dbName = await cloneDatabase(server, template);
  await asOwner(`
    CREATE TABLE iso_parent (tenant_id uuid NOT NULL REFERENCES tenant (id), id uuid NOT NULL, name text NOT NULL,
                             PRIMARY KEY (tenant_id, id));
    SELECT create_tenant_table_policy('iso_parent');
    CREATE TABLE iso_child (tenant_id uuid NOT NULL REFERENCES tenant (id), id uuid NOT NULL, parent_id uuid NOT NULL,
                            PRIMARY KEY (tenant_id, id),
                            FOREIGN KEY (tenant_id, parent_id) REFERENCES iso_parent (tenant_id, id));
    SELECT create_tenant_table_policy('iso_child');`);
  db = Db.connect({ connectionString: server.url('dms_api', dbName), max: 2 });
  platform = PlatformDb.connect({ connectionString: server.url('dms_platform', dbName), max: 2 });
  await platform.platformTx(async (trx) => {
    await trx
      .insertInto('tenant')
      .values([
        { id: A, slug: 'iso-a', name: 'A', status: 'active' },
        { id: B, slug: 'iso-b', name: 'B', status: 'active' },
      ])
      .execute();
  });
}, 180_000);

afterAll(async () => {
  await db?.destroy();
  await platform?.destroy();
  if (dbName) await dropDatabase(server, dbName);
  if (template) await dropDatabase(server, template);
  await server?.stop();
});

const parents = (trx: Tx) => sql<{ id: string; name: string }>`select id, name from iso_parent order by name`.execute(trx);

describe('RLS coverage (D-33)', () => {
  it('every migrated tenant table is covered', async () => {
    const fresh = await cloneDatabase(server, template);
    try {
      expect(await checkRlsCoverage(server.url('dms_owner', fresh))).toEqual([]);
    } finally {
      await dropDatabase(server, fresh);
    }
  });

  it('detects a table without tenant_id, RLS, unique key or composite FK', async () => {
    const fresh = await cloneDatabase(server, template);
    try {
      const c = new pg.Client({ connectionString: server.url('dms_owner', fresh) });
      await c.connect();
      await c.query(`
        CREATE TABLE bad_no_tenant (id uuid PRIMARY KEY);
        CREATE TABLE good (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
        SELECT create_tenant_table_policy('good');
        CREATE TABLE bad_fk (tenant_id uuid NOT NULL, id uuid NOT NULL, good_id uuid, PRIMARY KEY (tenant_id, id));
        CREATE UNIQUE INDEX ON good (id);
        ALTER TABLE bad_fk ADD FOREIGN KEY (good_id) REFERENCES good (id);
        SELECT create_tenant_table_policy('bad_fk');
        CREATE TABLE bad_unforced (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
        ALTER TABLE bad_unforced ENABLE ROW LEVEL SECURITY;`);
      await c.end();
      const problems = await checkRlsCoverage(server.url('dms_owner', fresh));
      const byTable = (t: string) => problems.filter((p) => p.table === t).map((p) => p.problem);
      expect(byTable('bad_no_tenant')).toEqual(expect.arrayContaining(['missing tenant_id column', 'row level security not enabled']));
      expect(byTable('bad_fk').join()).toMatch(/not composite/);
      expect(byTable('bad_unforced')).toEqual(expect.arrayContaining(['row level security not forced', 'missing tenant_isolation policy']));
      expect(byTable('good')).toEqual([]);
    } finally {
      await dropDatabase(server, fresh);
    }
  });
});

describe('tenant isolation (D-33)', () => {
  const pa = randomUUID();
  const pb = randomUUID();

  beforeAll(async () => {
    await db.tx({ tenantId: A }, (trx) => sql`insert into iso_parent (tenant_id, id, name) values (${A}, ${pa}, 'a-root')`.execute(trx));
    await db.tx({ tenantId: B }, (trx) => sql`insert into iso_parent (tenant_id, id, name) values (${B}, ${pb}, 'b-root')`.execute(trx));
  });

  it('the same query returns disjoint rows per tenant', async () => {
    const a = await db.tx({ tenantId: A }, parents);
    const b = await db.tx({ tenantId: B }, parents);
    expect(a.rows.map((r) => r.name)).toEqual(['a-root']);
    expect(b.rows.map((r) => r.name)).toEqual(['b-root']);
  });

  it('a tenant cannot write a row for another tenant', async () => {
    await expect(
      db.tx({ tenantId: A }, (trx) => sql`insert into iso_parent (tenant_id, id, name) values (${B}, ${randomUUID()}, 'sneaky')`.execute(trx)),
    ).rejects.toThrow(/row-level security/);
    await expect(db.tx({ tenantId: A }, (trx) => sql`update iso_parent set tenant_id = ${B} where id = ${pa}`.execute(trx))).rejects.toThrow(
      /row-level security/,
    );
  });

  it('a tenant cannot see, update or delete another tenant row by id', async () => {
    const upd = await db.tx({ tenantId: A }, (trx) => sql`update iso_parent set name = 'pwned' where id = ${pb}`.execute(trx));
    const del = await db.tx({ tenantId: A }, (trx) => sql`delete from iso_parent where id = ${pb}`.execute(trx));
    expect(upd.numAffectedRows).toBe(0n);
    expect(del.numAffectedRows).toBe(0n);
    expect((await db.tx({ tenantId: B }, parents)).rows[0]?.name).toBe('b-root');
  });

  it('a composite FK to another tenant row is rejected', async () => {
    await expect(
      db.tx({ tenantId: A }, (trx) => sql`insert into iso_child (tenant_id, id, parent_id) values (${A}, ${randomUUID()}, ${pb})`.execute(trx)),
    ).rejects.toThrow(/foreign key/);
    await db.tx({ tenantId: A }, (trx) => sql`insert into iso_child (tenant_id, id, parent_id) values (${A}, ${randomUUID()}, ${pa})`.execute(trx));
  });

  it('without a tenant set, dms_api sees 0 rows and cannot insert (fail closed)', async () => {
    const c = new pg.Client({ connectionString: server.url('dms_api', dbName) });
    await c.connect();
    try {
      expect((await c.query('select count(*)::int as n from iso_parent')).rows[0].n).toBe(0);
      await expect(c.query('insert into iso_parent (tenant_id, id, name) values ($1, $2, $3)', [A, randomUUID(), 'x'])).rejects.toThrow(
        /row-level security/,
      );
      // A transaction-local tenant does not survive its transaction on the same connection.
      await c.query('begin');
      await c.query(`select set_config('app.tenant_id', $1, true)`, [A]);
      expect((await c.query('select count(*)::int as n from iso_parent')).rows[0].n).toBe(1);
      await c.query('commit');
      expect((await c.query('select count(*)::int as n from iso_parent')).rows[0].n).toBe(0);
    } finally {
      await c.end();
    }
  });

  it('dms_api has no access to platform tables; dms_platform does', async () => {
    await expect(db.tx({ tenantId: A }, (trx) => trx.selectFrom('tenant').selectAll().execute())).rejects.toThrow(/permission denied/);
    const all = await platform.platformTx((trx) => trx.selectFrom('tenant').select('slug').where('id', 'in', [A, B]).execute());
    expect(all.map((t) => t.slug).sort()).toEqual(['iso-a', 'iso-b']);
  });

  it('the owner is subject to forced RLS too', async () => {
    expect((await asOwner('select count(*)::int as n from iso_parent')).rows[0].n).toBe(0);
  });
});
