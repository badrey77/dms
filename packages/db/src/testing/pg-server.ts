/**
 * @dms/db/testing: a Postgres 16 server for integration tests, initialized with the same scripts as the
 * dev stack (infra/postgres/init: roles, extensions, pgboss schema), plus template-database cloning.
 * Test-only: needs the `testcontainers` dev dependency. @dms/testing builds on it.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../migrate.js';

export const INFRA_PG_INIT_DIR = fileURLToPath(new URL('../../../../infra/postgres/init/', import.meta.url));

export type DbRole = 'dms_owner' | 'dms_api' | 'dms_worker' | 'dms_platform' | 'dms_relay' | 'dms_records' | 'dms_audit_admin';

export interface PgServer {
  host: string;
  port: number;
  /** Connection string for a role (dev password = role name) or the superuser. */
  url(role: DbRole | 'postgres', database: string): string;
  stop(): Promise<void>;
}

/**
 * Start Postgres. With `DMS_TEST_PG=postgres://postgres:postgres@localhost:5432` an existing server that ran
 * the infra init scripts (e.g. `pnpm dev:up`) is reused instead of a container.
 */
export async function startPgServer(): Promise<PgServer> {
  const existing = process.env.DMS_TEST_PG;
  if (existing) {
    const u = new URL(existing);
    const host = u.hostname;
    const port = Number(u.port || 5432);
    return {
      host,
      port,
      url: (role, db) =>
        role === 'postgres'
          ? `postgres://${u.username}:${u.password}@${host}:${port}/${db}`
          : `postgres://${role}:${role}@${host}:${port}/${db}`,
      stop: async () => undefined,
    };
  }
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  const files = readdirSync(INFRA_PG_INIT_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => ({ source: join(INFRA_PG_INIT_DIR, f), target: `/docker-entrypoint-initdb.d/${f}` }));
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withUsername('postgres')
    .withPassword('postgres')
    .withDatabase('postgres')
    .withCopyFilesToContainer(files)
    .start();
  const host = container.getHost();
  const port = container.getPort();
  return {
    host,
    port,
    url: (role, db) => `postgres://${role === 'postgres' ? 'postgres:postgres' : `${role}:${role}`}@${host}:${port}/${db}`,
    stop: async () => {
      await container.stop();
    },
  };
}

async function asSuperuser<T>(server: PgServer, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: server.url('postgres', 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Create a migrated template database (cloned from `dms_test`, which has the extensions and schemas),
 * once per process. Clone it per test file with {@link cloneDatabase}.
 */
export async function createMigratedTemplate(server: PgServer, name = `dms_tpl_${randomBytes(4).toString('hex')}`): Promise<string> {
  await asSuperuser(server, (c) => c.query(`CREATE DATABASE ${name} TEMPLATE dms_test OWNER dms_owner`));
  await migrate({ connectionString: server.url('dms_owner', name) });
  return name;
}

/** Fast per-test database: `CREATE DATABASE … TEMPLATE <template>`. */
export async function cloneDatabase(server: PgServer, template: string, name = `dms_t_${randomBytes(6).toString('hex')}`): Promise<string> {
  await asSuperuser(server, (c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${template} OWNER dms_owner`));
  return name;
}

export async function dropDatabase(server: PgServer, name: string): Promise<void> {
  await asSuperuser(server, (c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
}
