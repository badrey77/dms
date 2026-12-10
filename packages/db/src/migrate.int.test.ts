import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MigrationError, loadMigrations, migrate } from './migrate.js';
import { cloneDatabase, dropDatabase, startPgServer, type PgServer } from './testing/pg-server.js';

let server: PgServer;
let dbName: string;

beforeAll(async () => {
  server = await startPgServer();
  dbName = await cloneDatabase(server, 'dms_test');
}, 120_000);

afterAll(async () => {
  if (dbName) await dropDatabase(server, dbName);
  await server?.stop();
});

describe('migrate', () => {
  it('applies every migration once and is idempotent', async () => {
    const url = server.url('dms_owner', dbName);
    const all = await loadMigrations();
    const first = await migrate({ connectionString: url });
    expect(first.applied).toEqual(all.map((m) => m.file));
    const second = await migrate({ connectionString: url });
    expect(second.applied).toEqual([]);
  });

  it('serializes concurrent runners with the advisory lock', async () => {
    const other = await cloneDatabase(server, 'dms_test');
    try {
      const url = server.url('dms_owner', other);
      const [a, b] = await Promise.all([migrate({ connectionString: url }), migrate({ connectionString: url })]);
      expect(a.applied.length + b.applied.length).toBe((await loadMigrations()).length);
    } finally {
      await dropDatabase(server, other);
    }
  });

  it('refuses an edited (checksum mismatch) migration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    const other = await cloneDatabase(server, 'dms_test');
    try {
      const url = server.url('dms_owner', other);
      writeFileSync(join(dir, '0001_t.sql'), 'create table t_demo (id int);');
      await migrate({ connectionString: url, dir });
      writeFileSync(join(dir, '0001_t.sql'), 'create table t_demo (id bigint);');
      await expect(migrate({ connectionString: url, dir })).rejects.toBeInstanceOf(MigrationError);
    } finally {
      await dropDatabase(server, other);
    }
  });

  it('rolls back a failing migration entirely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    const other = await cloneDatabase(server, 'dms_test');
    try {
      const url = server.url('dms_owner', other);
      writeFileSync(join(dir, '0001_bad.sql'), 'create table t_half (id int); select 1/0;');
      await expect(migrate({ connectionString: url, dir })).rejects.toThrow(/0001_bad.sql failed/);
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      const { rows } = await c.query("select to_regclass('t_half') as t");
      await c.end();
      expect(rows[0].t).toBeNull();
    } finally {
      await dropDatabase(server, other);
    }
  });
});

describe('pgboss schema grants (infra/postgres/init/03-pgboss.sql)', () => {
  it('lets dms_api and dms_worker use what either of them creates', async () => {
    const as = async <T>(role: 'dms_api' | 'dms_worker', fn: (c: pg.Client) => Promise<T>) => {
      const c = new pg.Client({ connectionString: server.url(role, dbName) });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    };
    await as('dms_worker', (c) => c.query('create table pgboss.t_worker (id serial primary key, v text)'));
    await as('dms_api', (c) => c.query('create table pgboss.t_api (id serial primary key, v text)'));
    for (const role of ['dms_api', 'dms_worker'] as const) {
      await as(role, async (c) => {
        for (const t of ['t_worker', 't_api']) {
          await c.query(`insert into pgboss.${t} (v) values ('x')`);
          await c.query(`update pgboss.${t} set v = 'y'`);
          await c.query(`delete from pgboss.${t}`);
        }
      });
    }
  });
});
