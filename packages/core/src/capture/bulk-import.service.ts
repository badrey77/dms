import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  decodeCursor,
  encodeCursor,
  newId,
  INGEST_READ_PERMISSIONS,
  type BatchRow,
  type BatchRowPage,
  type BatchRowsQuery,
  type BatchSubmitResult,
  type IngestBatch,
  type IngestBatchPage,
  type IngestJobStatus,
  type ListBatchesQuery,
  type ManifestRowError,
} from '@dms/contracts';
import { BatchUpdated, createEvent } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import { readAll, tenantKeys, type BlobStore } from '@dms/storage';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { BLOB_STORE } from '../content/tokens.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, PIPE_EVENTS_PORT, type PipeAccessPort, type PipeAuditPort, type PipeEventsPort } from '../content/ports.js';
import { UploadsService, requestHash } from '../content/uploads.service.js';
import { VolumeRegistry } from '../content/volume-registry.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { assertStorageQuota } from '../tenancy/quota-check.js';
import { batchCounts, batchStatusOf } from './batch-progress.js';
import { parseCsv } from './csv.js';
import { IngestService } from './ingest.service.js';
import { mimeOfFilename, baseName } from './mime.js';
import { listZip, readZip, normalizeZipName } from './zip.js';

/** Rows of one manifest (a batch is one transaction: all rows or none). */
export const MAX_BATCH_ROWS = 2000;
/** Errors reported at most (a manifest with more problems than this is not worth listing in full). */
const MAX_REPORTED_ERRORS = 500;

const ALIASES: Record<'file' | 'folder' | 'template', string[]> = {
  file: ['file', 'filepath', 'file_path', 'file path', 'path', 'filename'],
  folder: ['folder', 'folderpath', 'folder_path', 'folder path'],
  template: ['template', 'templatekey', 'template_key', 'template key'],
};

interface ParsedRow {
  line: number;
  file: string;
  folder: string;
  template: string;
  values: Record<string, string>;
}

interface Source {
  kind: 'zip' | 's3_prefix';
  /** Entry name -> size. */
  entries: Map<string, number>;
  read(names: string[]): Promise<Map<string, Uint8Array>>;
}

export interface SubmitBatchInput {
  manifest: Uint8Array;
  archive?: Uint8Array | undefined;
  s3Prefix?: string | undefined;
  dryRun: boolean;
  name?: string | undefined;
  idempotencyKey: string;
  traceparent?: string | undefined;
}

const ListCursor = z.object({ t: z.string(), id: z.uuid() });
const RowCursor = z.object({ n: z.number().int() });

/**
 * Bulk import (T10.20): a CSV manifest (file, folder, template, then one column per metadata field) plus a ZIP or an inbox
 * prefix. `dryRun` validates every row and returns the problems with the CSV line number (`row 57: unknown template
 * 'Invoce'`). A real run is all or nothing: if any row has a problem nothing is created (400 with the same list);
 * otherwise one batch and one ingest job per row are created in a single transaction. The manifest's template and values
 * travel as the job's capture manifest, so classification is pinned and the fields are filled without extraction hints.
 */
@Injectable()
export class BulkImportService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
    @Inject(BLOB_STORE) private readonly store: BlobStore,
    private readonly volumes: VolumeRegistry,
    private readonly uploads: UploadsService,
    private readonly ingest: IngestService,
  ) {}

  async submit(input: SubmitBatchInput): Promise<BatchSubmitResult> {
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    if (!input.archive === !input.s3Prefix)
      throw new AppError('VALIDATION_FAILED', 'Send exactly one of `archive` (a ZIP file) or `s3Prefix`');
    const hash = requestHash({
      manifest: createHash('sha256').update(input.manifest).digest('hex'),
      archive: input.archive ? createHash('sha256').update(input.archive).digest('hex') : null,
      s3Prefix: input.s3Prefix ?? null,
      name: input.name ?? null,
    });
    return this.db.tx(async (trx) => {
      if (!input.dryRun) {
        const prev = await trx
          .selectFrom('ingest_batch')
          .select(['id', 'request_hash'])
          .where('created_by', '=', userId)
          .where('idempotency_key', '=', input.idempotencyKey)
          .executeTakeFirst();
        if (prev) {
          if (prev.request_hash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED');
          const batch = await this.loadBatch(trx, prev.id);
          return { dryRun: false, ok: true, rowCount: batch.counts.total, errors: [], batch };
        }
      }
      const source = await this.openSource(input, tenantId, trx);
      const { rows, errors } = await this.validate(trx, userId, input.manifest, source);
      // Quotas are limits of the request, not row problems (D-38): files per batch and storage.
      const limits = await trx.selectFrom('tenant_upload_limits').select(['files_per_batch', 'max_file_bytes']).executeTakeFirst();
      const perBatch = limits?.files_per_batch == null ? undefined : Number(limits.files_per_batch);
      if (perBatch !== undefined && rows.length > perBatch)
        throw new AppError('QUOTA_EXCEEDED', `A batch can hold ${perBatch} files; the manifest has ${rows.length} rows`, {
          limit: { metric: 'filesPerBatch', limit: perBatch, used: 0, requested: rows.length },
        });
      const totalBytes = rows.reduce((a, r) => a + (source.entries.get(r.file) ?? 0), 0);
      await assertStorageQuota(trx, totalBytes);

      if (input.dryRun) return { dryRun: true, ok: errors.length === 0, rowCount: rows.length, errors, batch: null };
      if (errors.length > 0)
        throw new AppError('VALIDATION_FAILED', `${errors.length} manifest ${errors.length === 1 ? 'row has' : 'rows have'} errors; nothing was imported`, {
          errors: errors.map((e) => ({ path: `row ${e.line}`, message: e.message, ...(e.field && { code: e.field }) })),
        });

      const batchId = newId();
      await trx
        .insertInto('ingest_batch')
        .values({
          tenant_id: tenantId,
          id: batchId,
          created_by: userId,
          source: 'bulk',
          status: 'running',
          counts: JSON.stringify({}),
          name: input.name ?? null,
          source_kind: source.kind,
          total: rows.length,
          idempotency_key: input.idempotencyKey,
          request_hash: hash,
        })
        .execute();
      const folderIds = await this.resolveFolders(trx, rows.map((r) => r.folder));
      const files = await source.read([...new Set(rows.map((r) => r.file))]);
      for (const row of rows) {
        const data = files.get(row.file);
        if (!data) throw new AppError('INTERNAL', `row ${row.line}: file vanished from the source`);
        const filename = baseName(row.file);
        const uploadId = await this.uploads.stageFor(trx, tenantId, userId, { filename, contentType: mimeOfFilename(filename), data }, { skipQuota: true });
        const { job } = await this.ingest.createJob(trx, {
          userId,
          source: 'bulk',
          uploadIds: [uploadId],
          target: { kind: 'folder', folderId: folderIds.get(row.folder)! },
          batchId,
          rightsChecked: true,
          ...((row.template || Object.keys(row.values).length) && {
            manifest: { ...(row.template && { templateKey: row.template }), ...(Object.keys(row.values).length && { values: row.values }) },
          }),
          ...(input.traceparent && { traceparent: input.traceparent }),
        });
        await trx
          .insertInto('ingest_batch_row')
          .values({
            tenant_id: tenantId,
            id: newId(),
            batch_id: batchId,
            line_no: row.line,
            file_path: row.file,
            folder_path: row.folder,
            template_key: row.template || null,
            values: JSON.stringify(row.values),
            job_id: job.id,
          })
          .execute();
      }
      const counts = await batchCounts(trx, batchId, rows.length);
      await trx.updateTable('ingest_batch').set({ counts: JSON.stringify(counts), status: batchStatusOf(counts) }).where('id', '=', batchId).execute();
      await this.audit.record(trx, {
        action: 'ingest_batch.created',
        actorId: userId,
        resourceType: 'ingest_batch',
        resourceId: batchId,
        details: { rows: rows.length, sourceKind: source.kind, name: input.name ?? null, bytes: totalBytes },
      });
      await this.events.emit(
        trx,
        createEvent(BatchUpdated, {
          tenantId,
          actor: { type: 'user', id: userId },
          aggregateId: batchId,
          payload: { batchId, status: batchStatusOf(counts) },
        }),
      );
      return { dryRun: false, ok: true, rowCount: rows.length, errors: [], batch: await this.loadBatch(trx, batchId) };
    });
  }

  async get(id: string): Promise<IngestBatch> {
    const admin = await this.holdsRead();
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const b = await this.loadBatch(trx, id);
      if (b.submittedBy !== userId && !admin) throw new AppError('NOT_FOUND', 'Batch not found');
      return b;
    });
  }

  async list(q: ListBatchesQuery): Promise<IngestBatchPage> {
    const userId = this.ctx.requirePrincipal().userId;
    const all = q.submittedBy === 'all';
    if (all && !(await this.holdsRead()))
      throw new AppError('PERMISSION_REQUIRED', `Listing other users’ batches needs one of: ${INGEST_READ_PERMISSIONS.join(', ')}`, { permission: [...INGEST_READ_PERMISSIONS] });
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'invalid cursor');
    return this.db.read(async (trx) => {
      let sel = trx.selectFrom('ingest_batch').select('id').where('source', '=', 'bulk');
      if (!all) sel = sel.where('created_by', '=', userId);
      if (cursor) {
        const t = new Date(cursor.t);
        sel = sel.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]));
      }
      const rows = await sel.select('created_at').orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.limit + 1).execute();
      const page = rows.slice(0, q.limit);
      const items = await Promise.all(page.map((r) => this.loadBatch(trx, r.id)));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.created_at.toISOString(), id: last.id }) : null };
    });
  }

  async rows(id: string, q: BatchRowsQuery): Promise<BatchRowPage> {
    const admin = await this.holdsRead();
    const userId = this.ctx.requirePrincipal().userId;
    const cursor = q.cursor ? decodeCursor(q.cursor, RowCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'invalid cursor');
    return this.db.read(async (trx) => {
      const b = await trx.selectFrom('ingest_batch').select('created_by').where('id', '=', id).executeTakeFirst();
      if (!b || (b.created_by !== userId && !admin)) throw new AppError('NOT_FOUND', 'Batch not found');
      let sel = trx
        .selectFrom('ingest_batch_row as r')
        .leftJoin('ingest_job as j', (jn) => jn.onRef('j.id', '=', 'r.job_id').onRef('j.tenant_id', '=', 'r.tenant_id'))
        .select(['r.line_no', 'r.file_path', 'r.folder_path', 'r.template_key', 'r.values', 'r.job_id', 'j.status', 'j.document_id', 'j.errors'])
        .where('r.batch_id', '=', id);
      if (q.state) sel = sel.where('j.status', '=', q.state as IngestJobStatus);
      if (cursor) sel = sel.where('r.line_no', '>', cursor.n);
      const rows = await sel.orderBy('r.line_no').limit(q.limit + 1).execute();
      const page = rows.slice(0, q.limit);
      const items: BatchRow[] = page.map((r) => {
        const errs = (r.errors ?? []) as unknown as { code: string; message: string; stage: string | null }[];
        const last = errs.at(-1);
        return {
          lineNo: r.line_no,
          filePath: r.file_path,
          folderPath: r.folder_path,
          templateKey: r.template_key,
          values: (r.values ?? {}) as Record<string, unknown>,
          jobId: r.job_id,
          state: (r.status ?? 'queued') as IngestJobStatus,
          documentId: r.document_id ?? null,
          error: r.status === 'failed' && last ? { code: last.code, message: last.message, stage: last.stage ?? null } : null,
        };
      });
      const tail = page[page.length - 1];
      return { items, nextCursor: rows.length > q.limit && tail ? encodeCursor({ n: tail.line_no }) : null };
    });
  }

  private async loadBatch(trx: Tx, id: string): Promise<IngestBatch> {
    const b = await trx.selectFrom('ingest_batch').selectAll().where('id', '=', id).executeTakeFirst();
    if (!b) throw new AppError('NOT_FOUND', 'Batch not found');
    // Live counts (cheap, indexed): the stored copy is only a cache for events.
    const counts = await batchCounts(trx, id, b.total);
    return {
      id: b.id,
      name: b.name,
      status: batchStatusOf(counts) === 'open' ? (b.status as IngestBatch['status']) : batchStatusOf(counts),
      sourceKind: b.source_kind as IngestBatch['sourceKind'],
      counts,
      submittedBy: b.created_by,
      createdAt: b.created_at.toISOString(),
      updatedAt: b.updated_at.toISOString(),
    };
  }

  private async holdsRead(): Promise<boolean> {
    const principal = this.ctx.requirePrincipal();
    for (const p of INGEST_READ_PERMISSIONS) if (await this.access.hasPermission(principal, p)) return true;
    return false;
  }

  private async openSource(input: SubmitBatchInput, tenantId: string, trx: Tx): Promise<Source> {
    if (input.archive) {
      const data = input.archive;
      const entries = listZip(data);
      const expanded = [...entries.values()].reduce((a, b) => a + b, 0);
      if (expanded > 2 * 1024 ** 3) throw new AppError('PAYLOAD_TOO_LARGE', 'The archive expands to more than 2 GiB');
      return { kind: 'zip', entries, read: async (names) => readZip(data, new Set(names)) };
    }
    const prefix = input.s3Prefix!.replace(/^\/+|\/+$/g, '');
    if (!prefix || prefix.split('/').some((s) => s === '..' || s === '.' || s === '')) throw new AppError('VALIDATION_FAILED', 's3Prefix must be a relative path without ".."');
    const staging = await this.volumes.forRole(trx, 'staging');
    const keys = this.volumes.keys(staging, tenantId);
    const root = `${keys.path('inbox', ...prefix.split('/')) }/`;
    const listed = await this.store.list(staging.bucket, root, { limit: MAX_BATCH_ROWS * 2 });
    const entries = new Map(listed.map((o) => [o.key.slice(root.length), o.size] as const));
    return {
      kind: 's3_prefix',
      entries,
      read: async (names) => {
        const out = new Map<string, Uint8Array>();
        for (const n of names) {
          const res = await this.store.get({ bucket: staging.bucket, key: tenantKeys(tenantId, staging.prefix ? { volumePrefix: staging.prefix } : {}).path('inbox', ...prefix.split('/'), ...n.split('/')) });
          out.set(n, await readAll(res.body));
        }
        return out;
      },
    };
  }

  /** Every row problem of the manifest, by CSV line. Never throws for a bad row. */
  private async validate(trx: Tx, userId: string, manifest: Uint8Array, source: Source): Promise<{ rows: ParsedRow[]; errors: ManifestRowError[] }> {
    const errors: ManifestRowError[] = [];
    const err = (line: number, message: string, field?: string) => {
      if (errors.length < MAX_REPORTED_ERRORS) errors.push({ line, message, ...(field && { field }), text: `row ${line}: ${message}` });
    };
    const { records } = parseCsv(new TextDecoder('utf-8').decode(manifest));
    const header = records[0];
    if (!header) {
      err(1, 'the manifest is empty');
      return { rows: [], errors };
    }
    const names = header.cells.map((c) => c.trim());
    const colOf = (key: keyof typeof ALIASES) => names.findIndex((n) => ALIASES[key].includes(n.toLowerCase()));
    const iFile = colOf('file');
    const iFolder = colOf('folder');
    const iTemplate = colOf('template');
    if (iFile < 0) err(1, 'the manifest needs a "file" column', 'file');
    if (iFolder < 0) err(1, 'the manifest needs a "folder" column', 'folder');
    const fixed = new Set([iFile, iFolder, iTemplate]);
    const fieldCols = names.map((n, i) => ({ n, i })).filter(({ n, i }) => !fixed.has(i) && n !== '');
    const seenCols = new Set<string>();
    for (const { n } of fieldCols) {
      if (seenCols.has(n)) err(1, `column '${n}' appears twice`, n);
      seenCols.add(n);
    }
    if (iFile < 0 || iFolder < 0) return { rows: [], errors };
    const data = records.slice(1);
    if (data.length === 0) err(1, 'the manifest has no rows');
    if (data.length > MAX_BATCH_ROWS) {
      err(data[MAX_BATCH_ROWS]!.line, `a manifest can hold ${MAX_BATCH_ROWS} rows at most`);
      return { rows: [], errors };
    }

    const rows: ParsedRow[] = data.map((r) => {
      const values: Record<string, string> = {};
      for (const { n, i } of fieldCols) {
        const v = (r.cells[i] ?? '').trim();
        if (v !== '') values[n] = v;
      }
      return { line: r.line, file: normalizeZipName((r.cells[iFile] ?? '').trim()), folder: (r.cells[iFolder] ?? '').trim(), template: iTemplate >= 0 ? (r.cells[iTemplate] ?? '').trim() : '', values };
    });

    // Templates and their fields.
    const keys = [...new Set(rows.map((r) => r.template).filter(Boolean))];
    const templates = new Map<string, { id: string; status: string; fields: Set<string> }>();
    if (keys.length) {
      const found = await trx.selectFrom('template').select(['id', 'key', 'status']).where('key', 'in', keys).execute();
      const fields = found.length ? await trx.selectFrom('template_field').select(['template_id', 'key']).where('template_id', 'in', found.map((t) => t.id)).execute() : [];
      for (const t of found) templates.set(t.key, { id: t.id, status: t.status, fields: new Set(fields.filter((f) => f.template_id === t.id).map((f) => f.key)) });
    }
    const folderIds = await this.resolveFolders(trx, [...new Set(rows.map((r) => r.folder).filter(Boolean))]);
    const rightsCache = new Map<string, string | null>();
    const maxFile = (await trx.selectFrom('tenant_upload_limits').select('max_file_bytes').executeTakeFirst())?.max_file_bytes;

    for (const r of rows) {
      if (!r.file) err(r.line, 'file is empty', 'file');
      else if (!source.entries.has(r.file)) err(r.line, `file '${r.file}' not found in the ${source.kind === 'zip' ? 'archive' : 'prefix'}`, 'file');
      else {
        const size = source.entries.get(r.file)!;
        if (size === 0) err(r.line, `file '${r.file}' is empty`, 'file');
        else if (maxFile != null && size > Number(maxFile)) err(r.line, `file '${r.file}' is larger than the workspace limit of ${maxFile} bytes`, 'file');
      }
      if (!r.folder) err(r.line, 'folder is empty', 'folder');
      else {
        const id = folderIds.get(r.folder);
        if (!id) err(r.line, `unknown folder '${r.folder}'`, 'folder');
        else {
          if (!rightsCache.has(id)) {
            try {
              await this.access.assertCanCreateInFolder(trx, userId, id);
              rightsCache.set(id, null);
            } catch (e) {
              if (!(e instanceof AppError) || (e.code !== 'ACL_DENIED' && e.code !== 'NOT_FOUND')) throw e;
              rightsCache.set(id, `you cannot create documents in folder '${r.folder}'`);
            }
          }
          const denied = rightsCache.get(id);
          if (denied) err(r.line, denied, 'folder');
        }
      }
      const tpl = r.template ? templates.get(r.template) : undefined;
      if (r.template && !tpl) err(r.line, `unknown template '${r.template}'`, 'template');
      else if (tpl && tpl.status !== 'active') err(r.line, `template '${r.template}' is ${tpl.status}, not active`, 'template');
      const given = Object.keys(r.values);
      if (given.length && !r.template) err(r.line, `columns ${given.map((g) => `'${g}'`).join(', ')} need a template`, given[0]);
      else if (tpl) for (const k of given) if (!tpl.fields.has(k)) err(r.line, `template '${r.template}' has no field '${k}'`, k);
    }
    return { rows, errors };
  }

  /** `/Finance/Inbox` (or `Finance/Inbox`) -> folder id, case-insensitive per segment; unknown paths are absent from the map. */
  private async resolveFolders(trx: Tx, paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const root = await trx.selectFrom('folder').select('id').where('parent_id', 'is', null).executeTakeFirst();
    if (!root) return out;
    const cache = new Map<string, string | null>([['', root.id]]);
    for (const p of new Set(paths)) {
      const segments = p.replaceAll('\\', '/').split('/').map((s) => s.trim()).filter(Boolean);
      let parent: string | null = root.id;
      let acc = '';
      for (const seg of segments) {
        acc = `${acc}/${seg.toLowerCase()}`;
        if (!cache.has(acc)) {
          const hit: { id: string } | undefined = parent
            ? await trx.selectFrom('folder').select('id').where('parent_id', '=', parent).where(sql<boolean>`lower(name) = ${seg.toLowerCase()}`).where('deleted_at', 'is', null).executeTakeFirst()
            : undefined;
          cache.set(acc, hit?.id ?? null);
        }
        parent = cache.get(acc) ?? null;
        if (!parent) break;
      }
      if (parent) out.set(p, parent);
    }
    return out;
  }
}
