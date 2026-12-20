import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { EventEnvelope } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { MetadataValue, ScalarValue } from '@dms/domain/metadata';
import { defineQueue } from '@dms/queue';
import type { SearchDocProjection, SearchPageText, SearchPlacement, SearchProvider } from '@dms/search';
import type { BlobStore, TenantKey } from '@dms/storage';
import { ContentService } from '../content/content.service.js';
import { RenditionService } from '../content/rendition.service.js';
import { redactedOcrParamsHash } from '../content/renditions.js';
import { BLOB_STORE } from '../content/tokens.js';
import { loadFields, readValues, type FieldRow } from '../metadata/field-values.js';
import { documentTags } from '../metadata/tags.service.js';
import { SEARCH_PROVIDER } from './tokens.js';

/** `search.reindex` (tenant job, T5.02): re-project every document of the tenant. */
export const SEARCH_REINDEX = defineQueue<{ requestedBy: string | null }>('search.reindex', { retryLimit: 1, expireInSeconds: 3600 });

/** Event types the `search` consumer subscribes to (phase5-interfaces §5.2). */
export const SEARCH_DOCUMENT_EVENTS = [
  'document.captured',
  'document.filed',
  'document.activated',
  'document.processing_started',
  'document.processing_failed',
  'document.review_required',
  'document.trashed',
  'document.restored',
  'document.renamed',
  'document.moved',
  'document.version_created',
  'document.record_declared',
  'document.disposed',
  'document.metadata_updated',
  'document.template_changed',
  'document.tags_changed',
] as const;
/** Redaction (Phase 11): the projection of a redacted document changes with the run, not with the original text. */
export const SEARCH_REDACTION_EVENTS = ['redaction.requested', 'redaction.applied'] as const;
export const SEARCH_SUBTREE_EVENTS = ['folder.moved', 'folder.trashed', 'folder.restored'] as const;
export const SEARCH_EVENT_TYPES: readonly string[] = [...SEARCH_DOCUMENT_EVENTS, ...SEARCH_SUBTREE_EVENTS, 'document.text_extracted', 'acl.reassigned', ...SEARCH_REDACTION_EVENTS];

const BATCH = 200;
const PLACEMENT_CHUNK = 1000;

/** Searchable text-like types: their values also go into the tsvector (weight B). */
const TEXT_TYPES = new Set(['text', 'longtext', 'enum', 'lookup']);

function scalars(v: MetadataValue): ScalarValue[] {
  if (v === null || v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/** Typed values for `search_document.fields` (money → amount). */
export function projectFields(fields: readonly FieldRow[], values: Record<string, MetadataValue>): { fields: Record<string, (string | number | boolean)[]>; text: string } {
  const out: Record<string, (string | number | boolean)[]> = {};
  const text: string[] = [];
  for (const f of fields) {
    if (!f.searchable || f.retired) continue;
    const vs = scalars(values[f.key] ?? null)
      .map((s) => (typeof s === 'object' ? s.amount : s))
      .filter((s) => s !== '' && s !== null && s !== undefined);
    if (!vs.length) continue;
    out[f.key] = vs;
    if (TEXT_TYPES.has(f.type)) text.push(...vs.map(String));
  }
  return { fields: out, text: text.join(' ') };
}

/**
 * Search projection writer (T5.02): what the `search` consumer and `search.reindex` run, in the event's tenant
 * transaction. Metadata is re-projected on every event; page text is re-read only when the current version changed
 * (or `document.text_extracted` for it). Folder moves and ACL reassignments update the subtree's rows set-based.
 */
@Injectable()
export class SearchIndexer {
  readonly #log = new Logger('SearchIndexer');

  constructor(
    @Inject(SEARCH_PROVIDER) private readonly provider: SearchProvider<Tx>,
    // PIPE providers (PipeModule, global in the api and the worker). Optional so that the standalone CLIs
    // (tenant:create, audit:verify), which load CoreModule alone, can still build the module graph.
    @Optional() private readonly content?: ContentService,
    @Optional() private readonly renditions?: RenditionService,
    @Optional() @Inject(BLOB_STORE) private readonly store?: BlobStore,
  ) {}

  async handle(trx: Tx, env: Pick<EventEnvelope, 'type' | 'aggregate' | 'payload' | 'documentId'>): Promise<void> {
    const p = (env.payload ?? {}) as Record<string, unknown>;
    if ((SEARCH_DOCUMENT_EVENTS as readonly string[]).includes(env.type)) {
      const id = (p.documentId as string | undefined) ?? env.documentId ?? env.aggregate.id;
      await this.indexDocument(trx, id);
      return;
    }
    if ((SEARCH_SUBTREE_EVENTS as readonly string[]).includes(env.type)) {
      await this.reprojectFolder(trx, (p.folderId as string | undefined) ?? env.aggregate.id);
      return;
    }
    if (env.type === 'document.text_extracted') {
      const versionId = (p.versionId as string | undefined) ?? env.aggregate.id;
      const doc = await trx.selectFrom('document').select('id').where('current_version_id', '=', versionId).executeTakeFirst();
      if (doc) await this.indexDocument(trx, doc.id, { forceText: true });
      return;
    }
    if ((SEARCH_REDACTION_EVENTS as readonly string[]).includes(env.type)) {
      const id = (p.documentId as string | undefined) ?? env.documentId;
      if (id) await this.indexDocument(trx, id, { forceText: true });
      return;
    }
    if (env.type === 'acl.reassigned') {
      if (p.resourceType === 'document') await this.reprojectDocuments(trx, sql`d.id = ${p.resourceId as string}::uuid`);
      else await this.reprojectFolder(trx, p.resourceId as string);
    }
  }

  /** Project one document; returns what happened. */
  async indexDocument(trx: Tx, documentId: string, opts: { forceText?: boolean } = {}): Promise<'indexed' | 'removed'> {
    const d = await trx
      .selectFrom('document as d')
      .innerJoin('folder as f', 'f.id', 'd.folder_id')
      .leftJoin('document_version as v', (j) => j.onRef('v.id', '=', 'd.current_version_id'))
      .select([
        'd.id',
        'd.name',
        'd.folder_id',
        sql<string>`f.path::text`.as('folder_path'),
        'd.acl_id',
        'd.status',
        'd.created_by',
        'd.template_id',
        'd.created_at',
        'd.updated_at',
        'd.deleted_at',
        'd.current_version_id',
        'v.version_no',
        'v.mime',
        'v.page_count',
      ])
      .where('d.id', '=', documentId)
      .executeTakeFirst();
    if (!d || d.deleted_at || d.status === 'disposed') {
      await this.provider.remove(trx, documentId);
      return 'removed';
    }
    const tags = (await documentTags(trx, documentId)).map((t) => t.name);
    let projected: { fields: Record<string, (string | number | boolean)[]>; text: string } = { fields: {}, text: '' };
    if (d.template_id) {
      const fields = (await loadFields(trx, d.template_id)).filter((f) => f.searchable && !f.retired);
      if (fields.length) projected = projectFields(fields, await readValues(trx, documentId, fields));
    }
    const doc: SearchDocProjection = {
      documentId,
      folderId: d.folder_id,
      folderPath: d.folder_path,
      aclId: d.acl_id,
      status: d.status,
      createdBy: d.created_by,
      templateId: d.template_id,
      name: d.name,
      tags,
      fields: projected.fields,
      fieldText: projected.text,
      versionId: d.current_version_id,
      versionNo: d.version_no ?? null,
      mime: d.mime ?? null,
      pageCount: d.page_count ?? null,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
    };
    let pages: { versionId: string; pages: SearchPageText[]; original?: SearchPageText[] } | undefined;
    if (d.current_version_id) {
      const indexed = await this.provider.indexedTextVersion(trx, documentId);
      if (opts.forceText || indexed !== d.current_version_id) {
        const original = await this.pageTexts(trx, d.current_version_id);
        // A version sent to redaction (Phase 11): what callers without VIEW_UNREDACTED search is the redacted copy's text (nothing
        // until the copy exists); the original text is kept apart for the holders of that right.
        const redacted = await this.redactedPageTexts(trx, d.current_version_id);
        pages = redacted ? { versionId: d.current_version_id, pages: redacted, original } : { versionId: d.current_version_id, pages: original };
      }
    }
    await this.provider.upsert(trx, doc, pages);
    return 'indexed';
  }

  /** Page text of a version from its `ocr_text` blobs (`page.text_blob_sha256`). */
  async pageTexts(trx: Tx, versionId: string): Promise<SearchPageText[]> {
    const out: SearchPageText[] = [];
    if (!this.content || !this.renditions || !this.store) throw new Error('SearchIndexer needs PipeModule (content, renditions, blob store)');
    for (const p of await this.content.pages(trx, versionId)) {
      if (!p.textBlobSha256) continue;
      const text = await this.readText(trx, versionId, p.pageNo, p.textBlobSha256);
      if (text.trim()) out.push({ pageNo: p.pageNo, text });
    }
    return out;
  }

  /**
   * Page text of the latest completed redacted copy of a version (the `ocr_text` renditions of its revision); `[]` while a run
   * exists but no copy is complete; undefined when the version was never sent to redaction.
   */
  async redactedPageTexts(trx: Tx, versionId: string): Promise<SearchPageText[] | undefined> {
    if (!this.content || !this.renditions || !this.store) throw new Error('SearchIndexer needs PipeModule (content, renditions, blob store)');
    const runs = await trx.selectFrom('redaction_run').select(['revision', 'status']).where('version_id', '=', versionId).orderBy('revision', 'desc').execute();
    if (runs.length === 0) return undefined;
    const done = runs.find((r) => r.status === 'completed');
    if (!done) return [];
    const rows = await trx
      .selectFrom('rendition')
      .select(['page_no', 'blob_sha256'])
      .where('version_id', '=', versionId)
      .where('kind', '=', 'ocr_text')
      .where('params_hash', '=', redactedOcrParamsHash(done.revision))
      .orderBy('page_no')
      .execute();
    const out: SearchPageText[] = [];
    for (const r of rows) {
      if (r.page_no === null) continue;
      const text = await this.readText(trx, versionId, r.page_no, r.blob_sha256);
      if (text.trim()) out.push({ pageNo: r.page_no, text });
    }
    return out;
  }

  private async readText(trx: Tx, versionId: string, pageNo: number, sha256: string): Promise<string> {
    try {
      const ref = await this.renditions!.locate(trx, sha256);
      const res = await this.store!.get({ bucket: ref.bucket, key: ref.key as TenantKey });
      const chunks: Buffer[] = [];
      for await (const c of res.body) chunks.push(Buffer.from(c as Uint8Array));
      return Buffer.concat(chunks).toString('utf8');
    } catch (e) {
      this.#log.warn(`version ${versionId} page ${pageNo}: text not readable (${(e as Error).message})`);
      return '';
    }
  }

  /** Re-project folder path / ACL / status of every document in a folder's subtree (set-based). */
  async reprojectFolder(trx: Tx, folderId: string): Promise<number> {
    return this.reprojectDocuments(trx, sql`f.path <@ (select path from folder where id = ${folderId}::uuid)`);
  }

  private async reprojectDocuments(trx: Tx, where: ReturnType<typeof sql>): Promise<number> {
    const rows = await sql<{ id: string; folder_id: string; folder_path: string; acl_id: string; status: string }>`
      select d.id, d.folder_id, f.path::text as folder_path, d.acl_id, d.status::text as status
        from document d join folder f on f.id = d.folder_id
       where ${where} and d.deleted_at is null`.execute(trx);
    const placements: SearchPlacement[] = rows.rows.map((r) => ({ documentId: r.id, folderId: r.folder_id, folderPath: r.folder_path, aclId: r.acl_id, status: r.status }));
    for (let i = 0; i < placements.length; i += PLACEMENT_CHUNK) await this.provider.updatePlacement(trx, placements.slice(i, i + PLACEMENT_CHUNK));
    return placements.length;
  }

  /**
   * Rebuild the tenant's projection: every document in batches (each batch its own transaction through `run`), then
   * drop projected rows whose document is gone.
   */
  async reindexAll(run: <T>(fn: (trx: Tx) => Promise<T>) => Promise<T>): Promise<{ indexed: number; removed: number }> {
    let indexed = 0;
    let removed = 0;
    let after: string | null = null;
    for (;;) {
      const cursor: string | null = after;
      const ids = await run(async (trx) => {
        let q = trx.selectFrom('document').select('id').orderBy('id').limit(BATCH);
        if (cursor) q = q.where('id', '>', cursor);
        const batch = (await q.execute()).map((r) => r.id);
        for (const id of batch) {
          if ((await this.indexDocument(trx, id, { forceText: true })) === 'indexed') indexed += 1;
          else removed += 1;
        }
        return batch;
      });
      if (ids.length < BATCH) break;
      after = ids.at(-1)!;
    }
    after = null;
    for (;;) {
      const cursor: string | null = after;
      const ids = await run(async (trx) => {
        const batch = await this.provider.listIds(trx, cursor, BATCH);
        if (batch.length) {
          const live = await trx.selectFrom('document').select('id').where('id', 'in', batch).where('deleted_at', 'is', null).execute();
          const keep = new Set(live.map((r) => r.id));
          for (const id of batch) {
            if (keep.has(id)) continue;
            await this.provider.remove(trx, id);
            removed += 1;
          }
        }
        return batch;
      });
      if (ids.length < BATCH) break;
      after = ids.at(-1)!;
    }
    return { indexed, removed };
  }
}
