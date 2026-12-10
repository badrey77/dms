import {
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { Db, MissingTenantContextError, type TenantContext } from './db.js';
import { checksum } from './migrate.js';
import type { DB } from './generated/db.js';

const T1 = '0190f1d2-0000-7000-8000-000000000001';

/** Records every SQL statement instead of talking to Postgres. */
function recordingDb() {
  const statements: string[] = [];
  class RecordingConnection implements DatabaseConnection {
    async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(q.sql);
      return { rows: [] };
    }
    // eslint-disable-next-line require-yield
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('not supported');
    }
  }
  class RecordingDriver implements Driver {
    async init(): Promise<void> {}
    async releaseConnection(): Promise<void> {}
    async destroy(): Promise<void> {}
    async acquireConnection(): Promise<DatabaseConnection> {
      return new RecordingConnection();
    }
    async beginTransaction(_c: DatabaseConnection, settings: TransactionSettings): Promise<void> {
      statements.push(settings.accessMode ? `begin ${settings.accessMode}` : 'begin');
    }
    async commitTransaction(): Promise<void> {
      statements.push('commit');
    }
    async rollbackTransaction(): Promise<void> {
      statements.push('rollback');
    }
  }
  const kysely = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new RecordingDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db: Db.fromKysely(kysely), statements };
}

describe('Db.tx', () => {
  it('throws without a tenant context, before touching the database', async () => {
    const { db, statements } = recordingDb();
    await expect(db.tx(undefined as unknown as TenantContext, async () => 1)).rejects.toBeInstanceOf(MissingTenantContextError);
    await expect(db.tx({} as TenantContext, async () => 1)).rejects.toBeInstanceOf(MissingTenantContextError);
    await expect(db.tx({ tenantId: 'acme' }, async () => 1)).rejects.toBeInstanceOf(MissingTenantContextError);
    await expect(db.tx({ tenantId: T1, userId: 'bob' }, async () => 1)).rejects.toBeInstanceOf(MissingTenantContextError);
    expect(statements).toEqual([]);
  });

  it('sets app.tenant_id and app.user_id transaction-locally as the first statement', async () => {
    const { db, statements } = recordingDb();
    const result = await db.tx({ tenantId: T1 }, async (trx) => {
      await trx.selectNoFrom((eb) => eb.val(1).as('x')).execute();
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(statements[0]).toBe('begin');
    expect(statements[1]).toMatch(/set_config\('app\.tenant_id', \$1, true\), set_config\('app\.user_id', \$2, true\)/);
    expect(statements.at(-1)).toBe('commit');
  });

  it('runs read-only transactions on request', async () => {
    const { db, statements } = recordingDb();
    await db.tx({ tenantId: T1 }, async () => undefined, { readOnly: true });
    expect(statements[0]).toBe('begin read only');
  });

  it('rolls back when the callback throws', async () => {
    const { db, statements } = recordingDb();
    await expect(
      db.tx({ tenantId: T1 }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(statements.at(-1)).toBe('rollback');
  });
});

describe('migration checksum', () => {
  it('ignores CRLF vs LF', () => {
    expect(checksum('a\r\nb\r\n')).toBe(checksum('a\nb\n'));
  });
});
