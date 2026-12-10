import { PGlite } from '@electric-sql/pglite';
import { PgBoss, fromPglite } from 'pg-boss';
import { pgBossScenarios } from './__tests__/pg-boss-scenarios.js';

/**
 * Real pg-boss schema and SQL on embedded PGlite (no Docker). The same scenarios run against
 * PostgreSQL 16 in `pg-boss-job-queue.int.test.ts` (`pnpm test:int`).
 */
pgBossScenarios('PGlite', async () => {
  const pg = await PGlite.create();
  const boss = new PgBoss({ db: fromPglite(pg), backend: 'pglite', schema: 'pgboss' });
  return {
    boss,
    inTx: async (fn, outcome) => {
      await pg.transaction(async (tx) => {
        await fn({ executeSql: (text: string, values?: unknown[]) => tx.query(text, values ?? []) });
        if (outcome === 'rollback') await tx.rollback();
      });
    },
    close: () => pg.close(),
  };
});
