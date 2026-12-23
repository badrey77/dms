import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Env } from '@dms/config';
import { INGEST_OPERATE_PERMISSIONS, newId, type MaintenanceKind, type MaintenanceRun } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { BlobNotFoundError, type BlobStore, type TenantKey } from '@dms/storage';
import { RequestContext } from '../context/request-context.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { BLOB_GC, BLOB_SCRUB } from '../capture/queues.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, type PipeAccessPort, type PipeAuditPort } from './ports.js';
import { BLOB_STORE, PIPE_JOB_QUEUE } from './tokens.js';

const GC_BATCH = 500;
const KEEP_RUNS = 20;

interface Candidate {
  sha256: string;
  size_bytes: string;
  storage_key: string;
  bucket: string;
}

/**
 * Blob garbage collection and scrub (T10.25), per tenant, run by the worker (`maintenance.gc`, `maintenance.scrub`).
 *
 * GC deletes `file_blob` rows (and their objects) that nothing references, once they are older than the grace period:
 * "referenced" is every foreign key that points at `file_blob`, discovered from the catalog so that a table added later is
 * honoured without touching this code, and the delete itself relies on those keys too (a reference created concurrently
 * makes it fail and the blob stays). The object is deleted after the row's delete committed.
 *
 * Scrub re-reads a random sample, hashes it and records blobs whose bytes no longer match their name or that are gone.
 * Every run is a `maintenance_run` row (stats, error), visible to tenant admins and platform operators.
 */
@Injectable()
export class BlobMaintenanceService {
  readonly #log = new Logger('BlobMaintenance');
  #refs: { table: string; column: string }[] | undefined;

  constructor(
    private readonly database: DatabaseService,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    @Inject(ENV) private readonly env: Pick<Env, 'BLOB_GC_GRACE_HOURS' | 'BLOB_SCRUB_SAMPLE'>,
  ) {}

  runGc(tenantId: string, opts: { graceHours?: number } = {}): Promise<MaintenanceRun> {
    return this.run(tenantId, 'gc', async () => {
      const graceHours = opts.graceHours ?? this.env.BLOB_GC_GRACE_HOURS;
      const stats = { graceHours, candidates: 0, deleted: 0, bytes: 0, skipped: 0, skippedShared: 0, skippedHeld: 0 };
      const refs = await this.references(tenantId);
      for (let round = 0; round < 20; round++) {
        const batch = await this.database.db.tx({ tenantId }, (trx) => this.candidates(trx, refs, graceHours));
        if (batch.length === 0) break;
        stats.candidates += batch.length;
        let progressed = false;
        for (const c of batch) {
          const gone = await this.database.db
            .tx({ tenantId }, async (trx) => {
              await sql`delete from file_blob where sha256 = ${c.sha256}`.execute(trx);
              return true;
            })
            .catch((e: unknown) => {
              // A reference appeared since the candidate list was read: the foreign key refuses, the blob stays.
              if ((e as { code?: string }).code === '23503') return false;
              throw e;
            });
          if (!gone) {
            stats.skipped++;
            continue;
          }
          progressed = true;
          stats.deleted++;
          stats.bytes += Number(c.size_bytes);
          await this.store.delete({ bucket: c.bucket, key: c.storage_key as TenantKey }).catch((e: unknown) => this.#log.warn(`object ${c.storage_key} not deleted: ${(e as Error).message}`));
        }
        if (!progressed || batch.length < GC_BATCH) break;
      }
      // What the sweep left alone although it is past the grace period: still referenced (shared with, or only used by, a live
      // document or any other row that points at the blob), and of those, used by a document under legal hold.
      const left = await this.database.db.tx({ tenantId }, (trx) => this.agedButReferenced(trx, refs, graceHours));
      stats.skippedShared = left.shared;
      stats.skippedHeld = left.held;
      return { stats };
    });
  }

  runScrub(tenantId: string, opts: { sample?: number } = {}): Promise<MaintenanceRun> {
    return this.run(tenantId, 'scrub', async () => {
      const sample = opts.sample ?? this.env.BLOB_SCRUB_SAMPLE;
      const picked = await this.database.db.tx({ tenantId }, async (trx) =>
        (
          await sql<{ sha256: string; size_bytes: string; storage_key: string; bucket: string }>`
            select b.sha256, b.size_bytes::text, b.storage_key, v.bucket
              from file_blob b join volume_info v on v.id = b.volume_id
             order by random() limit ${sample}`.execute(trx)
        ).rows,
      );
      const mismatches: { sha256: string; actual: string }[] = [];
      const missing: string[] = [];
      let verified = 0;
      for (const b of picked) {
        try {
          const res = await this.store.get({ bucket: b.bucket, key: b.storage_key as TenantKey });
          const hash = createHash('sha256');
          for await (const chunk of res.body) hash.update(chunk as Uint8Array);
          const actual = hash.digest('hex');
          if (actual === b.sha256) verified++;
          else mismatches.push({ sha256: b.sha256, actual });
        } catch (e) {
          if (e instanceof BlobNotFoundError) missing.push(b.sha256);
          else throw e;
        }
      }
      const bad = mismatches.length + missing.length;
      return { stats: { sampled: picked.length, verified, mismatches, missing }, ...(bad > 0 && { failure: `${mismatches.length} corrupt and ${missing.length} missing of ${picked.length} blobs checked` }) };
    });
  }

  private async run(tenantId: string, kind: MaintenanceKind, work: () => Promise<{ stats: Record<string, unknown>; failure?: string }>): Promise<MaintenanceRun> {
    const id = newId();
    await this.database.db.tx({ tenantId }, (trx) => trx.insertInto('maintenance_run').values({ tenant_id: tenantId, id, kind, status: 'running' }).execute());
    let status: 'ok' | 'error' = 'ok';
    let stats: Record<string, unknown> = {};
    let error: string | null = null;
    try {
      const r = await work();
      stats = r.stats;
      if (r.failure) {
        status = 'error';
        error = r.failure;
      }
    } catch (e) {
      status = 'error';
      error = (e as Error).message.slice(0, 1000);
      this.#log.error(`${kind} for tenant ${tenantId} failed: ${error}`);
    }
    return this.database.db.tx({ tenantId }, async (trx) => {
      await sql`update maintenance_run set status = ${status}, stats = ${JSON.stringify(stats)}::jsonb, error = ${error}, finished_at = now() where id = ${id}`.execute(trx);
      await sql`delete from maintenance_run where kind = ${kind} and id in (
                  select id from maintenance_run where kind = ${kind} order by started_at desc offset ${KEEP_RUNS})`.execute(trx);
      const row = await trx.selectFrom('maintenance_run').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      return toRun(row as unknown as RunRow);
    });
  }

  private async references(tenantId: string): Promise<{ table: string; column: string }[]> {
    if (this.#refs) return this.#refs;
    this.#refs = await this.database.db.tx({ tenantId }, async (trx) =>
      (
        await sql<{ tbl: string; col: string }>`
          select (select relname from pg_class where oid = c.conrelid) as tbl, a.attname as col
            from pg_constraint c
            join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[2]
           where c.confrelid = 'public.file_blob'::regclass and c.contype = 'f'`.execute(trx)
      ).rows.map((r) => ({ table: r.tbl, column: r.col })),
    );
    return this.#refs;
  }

  private async agedButReferenced(trx: Tx, refs: { table: string; column: string }[], graceHours: number): Promise<{ shared: number; held: number }> {
    const referenced = sql.join(
      refs.map((r) => sql`exists (select 1 from ${sql.table(r.table)} t where t.${sql.ref(r.column)} = b.sha256)`),
      sql` or `,
    );
    const held = sql`(
      exists (select 1 from document_version v join document d on d.id = v.document_id where d.legal_hold and v.original_blob_sha256 = b.sha256)
      or exists (select 1 from page p join document_version v on v.id = p.version_id join document d on d.id = v.document_id
                  where d.legal_hold and (p.image_blob_sha256 = b.sha256 or p.text_blob_sha256 = b.sha256))
      or exists (select 1 from rendition r join document_version v on v.id = r.version_id join document d on d.id = v.document_id
                  where d.legal_hold and r.blob_sha256 = b.sha256))`;
    const r = await sql<{ shared: string; held: string }>`
      select count(*) as shared, count(*) filter (where ${held}) as held
        from file_blob b
       where b.created_at < now() - make_interval(secs => ${graceHours * 3600}) and (${referenced})`.execute(trx);
    return { shared: Number(r.rows[0]?.shared ?? 0), held: Number(r.rows[0]?.held ?? 0) };
  }

  private async candidates(trx: Tx, refs: { table: string; column: string }[], graceHours: number): Promise<Candidate[]> {
    const notReferenced = refs.map((r) => sql`and not exists (select 1 from ${sql.table(r.table)} t where t.${sql.ref(r.column)} = b.sha256)`);
    const q = sql<Candidate>`
      select b.sha256, b.size_bytes::text, b.storage_key, v.bucket
        from file_blob b join volume_info v on v.id = b.volume_id
       where b.created_at < now() - make_interval(secs => ${graceHours * 3600}) ${sql.join(notReferenced, sql` `)}
       order by b.created_at limit ${GC_BATCH}`;
    return (await q.execute(trx)).rows;
  }
}

type RunRow = { id: string; kind: string; status: string; stats: unknown; error: string | null; started_at: Date; finished_at: Date | null };
const toRun = (r: RunRow): MaintenanceRun => ({
  id: r.id,
  kind: r.kind as MaintenanceKind,
  status: r.status as MaintenanceRun['status'],
  stats: (r.stats ?? {}) as Record<string, unknown>,
  error: r.error,
  startedAt: r.started_at.toISOString(),
  finishedAt: r.finished_at?.toISOString() ?? null,
});

/** `GET /admin/maintenance` and `POST /admin/maintenance/{kind}/run` (tenant admins: `admin.pipeline` or `ingest.admin`). */
@Injectable()
export class MaintenanceAdminService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    private readonly gc: BlobMaintenanceService,
  ) {}

  async list(): Promise<MaintenanceRun[]> {
    await this.assertAdmin();
    return this.db.read(async (trx) => {
      const rows = await trx.selectFrom('maintenance_run').selectAll().orderBy('started_at', 'desc').limit(KEEP_RUNS * 2).execute();
      return rows.map((r) => toRun(r as unknown as RunRow));
    });
  }

  /** DEV ONLY (`POST /dev/gc`): runs the GC now, in the request, with an optional grace period (hours, 0 allowed). */
  async runGcNow(graceHours?: number): Promise<MaintenanceRun> {
    await this.assertAdmin();
    return this.gc.runGc(this.ctx.requireTenant().id, graceHours === undefined ? {} : { graceHours });
  }

  async trigger(kind: MaintenanceKind): Promise<void> {
    await this.assertAdmin();
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    await this.db.tx(async (trx) => {
      await this.queue.send(kind === 'gc' ? BLOB_GC : BLOB_SCRUB, {}, { tenantId, userId, tx: trx, singletonKey: `maintenance:${kind}:now` });
      await this.audit.record(trx, { action: `maintenance.${kind}_requested`, actorId: userId, resourceType: 'maintenance_run', resourceId: newId(), details: { kind } });
    });
  }

  private async assertAdmin(): Promise<void> {
    const principal = this.ctx.requirePrincipal();
    for (const p of INGEST_OPERATE_PERMISSIONS) if (await this.access.hasPermission(principal, p)) return;
    throw new AppError('PERMISSION_REQUIRED', `Needs one of: ${INGEST_OPERATE_PERMISSIONS.join(', ')}`, { permission: [...INGEST_OPERATE_PERMISSIONS] });
  }
}
