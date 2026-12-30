/**
 * Permanent deletion of trashed documents from the server:
 *   node dist/cli/devms-purge.js --tenant <slug> --document <id> [--confirm-name <name>] [--gc-now]
 *   node dist/cli/devms-purge.js --tenant <slug> --empty-trash [--older-than-days <n>] [--gc-now]
 *
 * Same core service as the API, so the same refusals (not in the trash, record, legal hold); audited as `system:devms-cli`.
 * `--gc-now` then runs the blob garbage collector of the tenant with a 15-minute grace period instead of the usual 24 h:
 * the disk is freed at once, while a file being uploaded right now (blob stored, not yet referenced) is never collected.
 * `--gc-now` alone (with a tenant) only collects. Exit code: 0 done, 1 something refused or failed, 2 bad arguments.
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig, type Env } from '@dms/config';
import {
  AppError,
  BLOB_STORE,
  BlobMaintenanceService,
  CoreModule,
  PurgeService,
  RequestContext,
  TenantDb,
  TenantDirectory,
  TenantKeyRefs,
  createBlobStore,
  type PurgeResult,
  type ResolvedTenant,
} from '@dms/core';

const GC_NOW_GRACE_HOURS = 0.25;
export const USAGE =
  'usage: devms-purge --tenant <slug> (--document <id> [--confirm-name <name>] | --empty-trash [--older-than-days <n>]) [--gc-now]';

export interface PurgeArgs {
  tenant: string;
  document?: string;
  confirmName?: string;
  emptyTrash: boolean;
  olderThanDays: number;
  gcNow: boolean;
}

export function parsePurgeArgs(argv: string[]): PurgeArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      tenant: { type: 'string' },
      document: { type: 'string' },
      'confirm-name': { type: 'string' },
      'empty-trash': { type: 'boolean' },
      'older-than-days': { type: 'string' },
      'gc-now': { type: 'boolean' },
    },
  });
  const tenant = values.tenant?.trim().toLowerCase();
  if (!tenant) throw new Error('missing --tenant');
  const emptyTrash = values['empty-trash'] === true;
  const gcNow = values['gc-now'] === true;
  if (values.document !== undefined && emptyTrash) throw new Error('--document and --empty-trash exclude each other');
  if (values.document === undefined && !emptyTrash && !gcNow) throw new Error('one of --document, --empty-trash or --gc-now is required');
  if (values.document !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values.document)) throw new Error(`invalid --document: ${values.document}`);
  if (values['confirm-name'] !== undefined && values.document === undefined) throw new Error('--confirm-name goes with --document');
  const days = values['older-than-days'];
  if (days !== undefined && !emptyTrash) throw new Error('--older-than-days goes with --empty-trash');
  if (days !== undefined && !/^\d{1,5}$/.test(days)) throw new Error(`invalid --older-than-days: ${days}`);
  return {
    tenant,
    ...(values.document !== undefined && { document: values.document }),
    ...(values['confirm-name'] !== undefined && { confirmName: values['confirm-name'] }),
    emptyTrash,
    olderThanDays: days === undefined ? 0 : Number(days),
    gcNow,
  };
}

export interface PurgeDeps {
  tenant: (slug: string) => Promise<Pick<ResolvedTenant, 'id'> | null>;
  /** Runs `fn` with the tenant in the request context. */
  inTenant: <T>(slug: string, fn: () => Promise<T>) => Promise<T>;
  purge: (documentId: string, confirmName?: string) => Promise<PurgeResult>;
  trashedIds: (olderThanDays: number) => Promise<string[]>;
  gc: (tenantId: string) => Promise<{ status: string; error: string | null; stats: Record<string, unknown> }>;
}

export interface PurgeReport {
  lines: string[];
  exitCode: 0 | 1;
}

const reasonOf = (e: unknown): string => (e instanceof AppError ? `${e.code}: ${e.detail ?? e.message}` : e instanceof Error ? e.message : String(e));

export async function runPurge(deps: PurgeDeps, args: PurgeArgs): Promise<PurgeReport> {
  const tenant = await deps.tenant(args.tenant);
  if (!tenant) return { lines: [`error: unknown tenant ${args.tenant}`], exitCode: 1 };
  const lines: string[] = [];
  let exitCode: 0 | 1 = 0;
  await deps.inTenant(args.tenant, async () => {
    const ids = args.document !== undefined ? [args.document] : args.emptyTrash ? await deps.trashedIds(args.olderThanDays) : [];
    let done = 0;
    let bytes = 0;
    for (const id of ids) {
      try {
        const r = await deps.purge(id, args.confirmName);
        done++;
        bytes += r.bytes;
        lines.push(`purged ${id} "${r.name}" (${r.versionCount} version(s), ${r.bytes} bytes)`);
      } catch (e) {
        lines.push(`refused ${id} ${reasonOf(e)}`);
        // One named document that cannot go is a failure; in the whole trash, records and held documents are expected to stay.
        if (args.document !== undefined || !(e instanceof AppError)) exitCode = 1;
      }
    }
    if (args.document !== undefined || args.emptyTrash) lines.push(`${done} document(s) permanently deleted, ${ids.length - done} kept, ${bytes} bytes of versions`);
  });
  if (args.gcNow) {
    const run = await deps.gc(tenant.id);
    if (run.status !== 'ok') {
      lines.push(`garbage collection failed: ${run.error ?? 'unknown error'}`);
      exitCode = 1;
    } else lines.push(`garbage collection: ${Number(run.stats.deleted ?? 0)} blob(s) deleted, ${Number(run.stats.bytes ?? 0)} bytes freed`);
  } else if (args.document !== undefined || args.emptyTrash) {
    lines.push('the files are removed from storage by the next garbage collection (or add --gc-now)');
  }
  return { lines, exitCode };
}

async function main(): Promise<void> {
  let args: PurgeArgs;
  try {
    args = parsePurgeArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}\n${USAGE}`);
    process.exit(2);
  }
  const env: Env = loadConfig({ ...process.env, SERVICE_NAME: 'dms-devms-purge' });

  @Module({
    imports: [CoreModule.forRoot({ env, mode: 'standalone' })],
    providers: [
      { provide: BLOB_STORE, inject: [{ token: TenantKeyRefs, optional: true }], useFactory: (keyRefs?: TenantKeyRefs) => createBlobStore(env, keyRefs) },
      BlobMaintenanceService,
    ],
  })
  class CliModule {}

  const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error', 'warn'] });
  try {
    const directory = app.get(TenantDirectory);
    const ctx = app.get(RequestContext);
    const purges = app.get(PurgeService);
    const db = app.get(TenantDb);
    const report = await runPurge(
      {
        tenant: (slug) => directory.bySlug(slug),
        inTenant: async (slug, fn) => ctx.runForTenant((await directory.bySlug(slug))!, fn),
        purge: (id, confirmName) => purges.purgeFromCli(id, confirmName),
        trashedIds: (days) => db.tx((trx) => purges.trashedIds(trx, days)),
        gc: (tenantId) => app.get(BlobMaintenanceService).runGc(tenantId, { graceHours: GC_NOW_GRACE_HOURS }),
      },
      args,
    );
    console.log(report.lines.join('\n'));
    process.exitCode = report.exitCode;
  } finally {
    await app.close();
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '')) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
