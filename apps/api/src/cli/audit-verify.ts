/**
 * `pnpm audit:verify [<slug>...]` (T2.07): seal what is pending, then recompute every tenant's audit hash chain
 * (or the named tenants'). Exit code 1 when a chain is broken. Runs as dms_api inside each tenant's RLS context.
 *
 *   docker compose exec api node dist/cli/audit-verify.js            # all active tenants
 *   docker compose exec api node dist/cli/audit-verify.js acme
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@dms/config';
import { AuditSealService, CoreModule, DatabaseService, TenantDirectory } from '@dms/core';

async function main(): Promise<void> {
  const slugs = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const noSeal = process.argv.includes('--no-seal');
  const env = loadConfig({ ...process.env, SERVICE_NAME: 'dms-cli' });

  @Module({ imports: [CoreModule.forRoot({ env, mode: 'standalone' })] })
  class CliModule {}

  const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error', 'warn'] });
  let broken = 0;
  try {
    const directory = app.get(TenantDirectory);
    const seals = app.get(AuditSealService);
    const db = app.get(DatabaseService).db;
    const tenants = slugs.length
      ? await Promise.all(
          slugs.map(async (s) => {
            const t = await directory.bySlug(s);
            if (!t) throw new Error(`unknown tenant ${s}`);
            return t;
          }),
        )
      : await directory.listActive();
    for (const t of tenants) {
      if (!noSeal) await db.tx({ tenantId: t.id }, (trx) => seals.seal(trx));
      const r = await db.tx({ tenantId: t.id }, (trx) => seals.verify(trx));
      if (!r.ok) broken += 1;
      const status = r.ok ? 'OK    ' : 'BROKEN';
      console.log(`${status} ${t.slug.padEnd(12)} sealed ${String(r.sealed).padStart(6)}  unsealed ${String(r.unsealed).padStart(4)}  head ${r.headSeq ?? '-'} ${r.headHash?.slice(0, 16) ?? ''}`);
      if (r.mismatch) console.log(`       first broken link: seq ${r.mismatch.seq} (${r.mismatch.reason}) audit event ${r.mismatch.auditId}`);
    }
  } finally {
    await app.close();
  }
  process.exit(broken ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(2);
});
