import pg from 'pg';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { PgBoss } from 'pg-boss';
import { pgBossScenarios } from './__tests__/pg-boss-scenarios.js';

/**
 * Same scenarios as the PGlite test, on PostgreSQL 16. Uses PG_TEST_URL when set (e.g. the
 * compose Postgres), otherwise starts postgres:16-alpine with Testcontainers.
 */
pgBossScenarios('PostgreSQL 16', async () => {
  let container: StartedPostgreSqlContainer | undefined;
  let url = process.env['PG_TEST_URL'];
  if (!url) {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    url = container.getConnectionUri();
  }
  const schema = `pgboss_it_${Date.now().toString(36)}`;
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const boss = new PgBoss({ connectionString: url, schema, max: 4 });
  return {
    boss,
    inTx: async (fn, outcome) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await fn({ executeSql: (text: string, values?: unknown[]) => client.query(text, values) });
        await client.query(outcome === 'commit' ? 'COMMIT' : 'ROLLBACK');
      } finally {
        client.release();
      }
    },
    close: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
      await container?.stop();
    },
  };
});
