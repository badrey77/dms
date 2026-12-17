import { cloneDatabase, createMigratedTemplate, dropDatabase, startPgServer, type DbRole, type PgServer } from '@dms/db/testing';

export interface TestDatabase {
  server: PgServer;
  name: string;
  url(role: DbRole): string;
  drop(): Promise<void>;
}

let shared: Promise<{ server: PgServer; template: string }> | undefined;

/**
 * One Postgres (Testcontainers, or DMS_TEST_PG) and one migrated template per test process; each call clones
 * a fresh database from the template (template-DB cloning, T0.10).
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  shared ??= (async () => {
    const server = await startPgServer();
    const template = await createMigratedTemplate(server);
    return { server, template };
  })();
  const { server, template } = await shared;
  const name = await cloneDatabase(server, template);
  return { server, name, url: (role) => server.url(role, name), drop: () => dropDatabase(server, name) };
}

/** Stop the shared server (call from a global teardown; containers are also reaped by Ryuk). */
export async function stopTestDatabases(): Promise<void> {
  if (!shared) return;
  const { server, template } = await shared;
  await dropDatabase(server, template).catch(() => undefined);
  await server.stop();
  shared = undefined;
}

/** Run one statement as `role` (e.g. `dms_platform`) on a test database; for assertions and fixtures on platform tables. */
export async function execAs(db: TestDatabase, role: DbRole, text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: db.url(role) });
  await client.connect();
  try {
    return (await client.query(text, params)).rows as Record<string, unknown>[];
  } finally {
    await client.end();
  }
}
