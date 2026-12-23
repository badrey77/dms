import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  SEARCH_DEFAULT_LIMIT,
  decodeCursor,
  encodeCursor,
  type FacetValue,
  type ReindexAccepted,
  type SearchFacets,
  type SearchHit,
  type SearchRequest,
  type SearchResponse,
  type SearchSuggestions,
  type Suggestion,
  type SuggestQuery,
  type TemplateFieldType,
  type TemplateRef,
} from '@dms/contracts';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import type { ProviderFacets, SearchProvider, SearchSort, SearchVisibility } from '@dms/search';
import type { SqlBool } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { DocumentsService } from '../repository/documents.service.js';
import { FolderAccess } from '../repository/folder-access.js';
import { SearchCompiler, fieldKind, type CatalogField, type CatalogTemplate, type SearchCatalog } from './search-compiler.js';
import { SEARCH_REINDEX } from './search-indexer.js';
import { SEARCH_PROVIDER } from './tokens.js';

const Cursor = z.object({ o: z.number().int().min(0).max(10_000), h: z.string() });
const FACET_FIELD_TYPES = new Set(['text', 'enum', 'boolean', 'lookup']);
const HIT_FIELDS = 4;
const MODIFIED_LABELS: Record<string, string> = { '7d': 'Last 7 days', '30d': 'Last 30 days', '365d': 'Last year', older: 'Older' };
const STATUS_LABEL = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replaceAll('_', ' ');

interface Catalog extends SearchCatalog {
  templateRows: (CatalogTemplate & { status: string })[];
}

/**
 * Search (T5.04): `GET/POST /search` and `GET /search/suggest`. The caller's visibility (readable ACL ids, capture
 * rule) is computed here and applied by the provider to results, the total and every facet alike. Saved searches
 * (T5.05) run through {@link run} with the caller's rights.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly folders: FolderAccess,
    private readonly documents: DocumentsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    @Inject(SEARCH_PROVIDER) private readonly provider: SearchProvider<Tx>,
    // Optional: the standalone CLIs (tenant:create, audit:verify) load CoreModule without PipeModule.
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue | undefined,
  ) {}

  async search(req: SearchRequest, opts: { savedSearchId?: string } = {}): Promise<SearchResponse> {
    const started = Date.now();
    const principal = this.ctx.requirePrincipal();
    const limit = req.limit ?? SEARCH_DEFAULT_LIMIT;
    const hash = requestHash(req);
    let offset = 0;
    if (req.cursor) {
      const c = decodeCursor(req.cursor, Cursor);
      if (!c || c.h !== hash) throw new AppError('VALIDATION_FAILED', 'Invalid cursor (the query changed: start again without it)');
      offset = c.o;
    }
    const result = await this.db.read(async (trx) => {
      const scopePath = req.folderId ? String((await this.folders.load(trx, req.folderId, Rights.READ_META)).folder.path) : null;
      const catalog = await this.catalog(trx);
      const compiled = await new SearchCompiler(catalog).compile(req.q, req.filters, { fuzzy: req.fuzzy });
      const ps = this.authz.principalSetOf(principal);
      const readable = await this.authz.readableAclIds(trx, ps);
      const seesCapture = this.authz.hasPermission(principal, 'capture.review');
      const unredacted = await this.authz.readableAclIds(trx, ps, Rights.VIEW_UNREDACTED);
      const visibility: SearchVisibility = { readableAclIds: readable, userId: principal.userId, seesCapture, unredactedAclIds: unredacted };
      const sort: SearchSort = req.sort ?? (compiled.hasText ? 'relevance' : '-modified');
      const wantFacets = req.facets ?? true;
      const facetFieldsFor = (templateId: string) =>
        catalog.fields.filter((f) => f.templateId === templateId && FACET_FIELD_TYPES.has(f.type)).map((f) => ({ key: f.key, kind: fieldKind(f.type) }));
      const pinned = compiled.templateIds.length === 1 ? compiled.templateIds[0]! : null;
      const base = { pred: compiled.pred, visibility, scopePath, rank: compiled.rank, fuzzy: compiled.fuzzy, sort };
      const res = await this.provider.search(trx, { ...base, offset, limit, facets: wantFacets, facetFields: pinned ? facetFieldsFor(pinned) : [] });
      let fieldTemplate = pinned;
      if (wantFacets && !pinned && res.facets?.template.length === 1 && res.total > 0) {
        // The results have one template: add its field facets (same set, facets only).
        fieldTemplate = res.facets.template[0]!.value;
        const ff = facetFieldsFor(fieldTemplate);
        if (ff.length) {
          const again = await this.provider.search(trx, { ...base, offset: 0, limit: 0, facets: true, facetFields: ff });
          res.facets.fields = again.facets!.fields;
        }
      }
      const ids = res.hits.map((h) => h.documentId);
      const items = await this.documents.listItemsByIds(trx, ids, ps, principal.userId, readable, seesCapture);
      const created = await this.documents.creationInfo(trx, ids);
      const createdBy = new Map(created.map((c) => [c.id, c]));
      const authorIds = [...created.map((c) => c.created_by), ...(res.facets?.author.map((a) => a.value) ?? [])];
      const users = await this.users.summaries(trx, authorIds);
      const templates = new Map(catalog.templateRows.map((t) => [t.id, t]));
      const hits: SearchHit[] = [];
      for (const h of res.hits) {
        const item = items.get(h.documentId);
        const c = createdBy.get(h.documentId);
        if (!item || !c) continue; // changed since the provider read it: never show what the live check refuses
        const t = h.templateId ? templates.get(h.templateId) : undefined;
        const fields = t
          ? catalog.fields
              .filter((f) => f.templateId === t.id && h.fields[f.key]?.length)
              .slice(0, HIT_FIELDS)
              .map((f) => ({ key: f.key, label: f.label, type: f.type as TemplateFieldType, value: h.fields[f.key]!.length === 1 ? h.fields[f.key]![0] : h.fields[f.key] }))
          : [];
        hits.push({
          document: {
            ...item,
            createdAt: c.created_at.toISOString(),
            createdBy: c.created_by ? (users.get(c.created_by) ?? null) : null,
            template: t ? ({ id: t.id, key: t.key, name: t.name, status: t.status } as TemplateRef) : null,
            tags: h.tags,
            fields,
          },
          score: Math.round(h.score * 10_000) / 10_000,
          hitPage: h.hitPage,
          highlights: h.highlights,
        });
      }
      const facets = res.facets ? toFacets(res.facets, templates, users, catalog.fields.filter((f) => f.templateId === fieldTemplate)) : null;
      return { hits, total: res.total, facets, ast: compiled.ast, sort };
    });
    const next = offset + limit;
    const response: SearchResponse = {
      items: result.hits,
      nextCursor: next < result.total && next <= 10_000 ? encodeCursor({ o: next, h: hash }) : null,
      totalEstimate: result.total,
      totalExact: true,
      facets: result.facets,
      query: { q: req.q ?? '', ast: result.ast },
      tookMs: Date.now() - started,
    };
    await this.db.tx((trx) =>
      this.audit.record(trx, {
        action: 'search.executed',
        resourceType: 'search',
        resourceId: opts.savedSearchId ?? null,
        details: {
          q: (req.q ?? '').slice(0, 500),
          folderId: req.folderId ?? null,
          filters: req.filters ?? null,
          fuzzy: req.fuzzy ?? false,
          sort: result.sort,
          offset,
          total: result.total,
          tookMs: response.tookMs,
          ...(opts.savedSearchId ? { savedSearchId: opts.savedSearchId } : {}),
        },
      }),
    );
    return response;
  }

  /** `GET /search/suggest`: field keys, tags, readable document names, or values of `field:prefix`. */
  async suggest(q: SuggestQuery): Promise<SearchSuggestions> {
    const principal = this.ctx.requirePrincipal();
    const text = q.q.trim();
    return this.db.read(async (trx) => {
      const ps = this.authz.principalSetOf(principal);
      const visibility: SearchVisibility = {
        readableAclIds: await this.authz.readableAclIds(trx, ps),
        userId: principal.userId,
        seesCapture: this.authz.hasPermission(principal, 'capture.review'),
        unredactedAclIds: await this.authz.readableAclIds(trx, ps, Rights.VIEW_UNREDACTED),
      };
      const items: Suggestion[] = [];
      const colon = /^([A-Za-z][A-Za-z0-9_]*):(.*)$/.exec(text);
      if (colon) {
        const key = colon[1]!.toLowerCase();
        const prefix = colon[2]!.replace(/^"/, '');
        if (key === 'tag' || key === 'tags') {
          for (const t of await this.tagNames(trx, prefix, q.limit)) items.push({ kind: 'tag', label: t, insert: `tag:${quoteValue(t)}` });
        } else {
          const values = await this.provider.suggestFieldValues(trx, { visibility, key, prefix, limit: q.limit });
          for (const v of values) items.push({ kind: 'value', label: v, insert: `${key}:${quoteValue(v)}` });
        }
        return { items: items.slice(0, q.limit) };
      }
      if (!text) return { items };
      const lower = text.toLowerCase();
      const fields = await trx
        .selectFrom('template_field')
        .select(['key', 'label'])
        .distinctOn('key')
        .where('searchable', '=', true)
        .where('retired', '=', false)
        .where(sql<SqlBool>`starts_with(key, ${lower})`)
        .orderBy('key')
        .limit(3)
        .execute();
      for (const f of fields) items.push({ kind: 'field', label: `${f.label} (${f.key}:)`, insert: `${f.key}:` });
      for (const t of await this.tagNames(trx, text, 3)) items.push({ kind: 'tag', label: t, insert: `tag:${quoteValue(t)}` });
      const docs = await this.provider.suggestDocuments(trx, { visibility, prefix: text, limit: q.limit });
      for (const d of docs) items.push({ kind: 'document', label: d.name, insert: d.name, documentId: d.documentId });
      return { items: items.slice(0, q.limit) };
    });
  }

  /** `POST /admin/search/reindex` (admin.pipeline): queue `search.reindex` for the caller's tenant. */
  async requestReindex(): Promise<ReindexAccepted> {
    const principal = await this.authz.requirePermission('admin.pipeline', { type: 'search' });
    const tenantId = this.ctx.tenantContext().tenantId;
    // The worker creates its queues at start-up; creating it here too (idempotent) keeps the API independent of that.
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    const queue = this.queue;
    await queue.createQueue(SEARCH_REINDEX);
    await this.db.tx(async (trx) => {
      await queue.send(SEARCH_REINDEX, { requestedBy: principal.userId }, { tenantId, tx: trx, singletonKey: `search.reindex:${tenantId}`, singletonSeconds: 60 });
      await this.audit.record(trx, { action: 'search.reindex_requested', resourceType: 'search', details: {} });
    });
    return { queued: true };
  }

  private async tagNames(trx: Tx, prefix: string, limit: number): Promise<string[]> {
    // Tag names are a tenant vocabulary (GET /tags lists them to everyone); no counts.
    const rows = await trx
      .selectFrom('tag')
      .select('name')
      .where(sql<SqlBool>`starts_with(lower(name), ${prefix.toLowerCase()})`)
      .orderBy((eb) => eb.fn('lower', [eb.ref('name')]))
      .limit(limit)
      .execute();
    return rows.map((r) => r.name);
  }

  /**
   * Every document a query matches, ignoring rights (the legal-hold reconcile, T14.04): the saved query runs as the system so
   * a hold covers documents its creator may not read. Capped at `cap` ids. Not exposed over HTTP.
   */
  async matchingDocumentIds(trx: Tx, req: Pick<SearchRequest, 'q' | 'filters' | 'folderId'>, cap = 20_000): Promise<string[]> {
    const scopePath = req.folderId ? ((await sql<{ path: string }>`select path::text as path from folder where id = ${req.folderId}::uuid`.execute(trx)).rows[0]?.path ?? null) : null;
    if (req.folderId && scopePath === null) return [];
    const compiled = await new SearchCompiler(await this.catalog(trx)).compile(req.q, req.filters, { fuzzy: false });
    const acls = (await trx.selectFrom('acl').select('id').execute()).map((a) => a.id);
    const visibility: SearchVisibility = { readableAclIds: acls, userId: '00000000-0000-0000-0000-000000000000', seesCapture: true, unredactedAclIds: acls };
    const out: string[] = [];
    for (let offset = 0; out.length < cap; offset += 200) {
      const res = await this.provider.search(trx, { pred: compiled.pred, visibility, scopePath, rank: compiled.rank, fuzzy: compiled.fuzzy, sort: '-modified', offset, limit: 200, facets: false, facetFields: [] });
      out.push(...res.hits.map((h) => h.documentId));
      if (res.hits.length < 200) break;
    }
    return out.slice(0, cap);
  }

  private async catalog(trx: Tx): Promise<Catalog> {
    const [templates, fields] = await Promise.all([
      trx.selectFrom('template').select(['id', 'key', 'name', 'status']).orderBy('name').execute(),
      trx
        .selectFrom('template_field as tf')
        .innerJoin('template as t', 't.id', 'tf.template_id')
        .select(['tf.key', 'tf.label', 'tf.type', 'tf.template_id', 'tf.sort_order'])
        .where('tf.searchable', '=', true)
        .where('tf.retired', '=', false)
        .orderBy('t.name')
        .orderBy('tf.sort_order')
        .execute(),
    ]);
    const catalogFields: CatalogField[] = fields.map((f) => ({ key: f.key, label: f.label, type: f.type, templateId: f.template_id, position: f.sort_order }));
    return {
      templates,
      templateRows: templates,
      fields: catalogFields,
      resolveUsers: async (value: string) => {
        const v = value.toLowerCase();
        const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
        const rows = await trx
          .selectFrom('user')
          .select('id')
          .where((eb) => eb.or([eb(eb.fn('lower', [eb.ref('email')]), '=', v), eb(eb.fn('lower', [eb.ref('display_name')]), '=', v), ...(isId ? [eb('id', '=', v)] : [])]))
          .limit(50)
          .execute();
        return rows.map((r) => r.id);
      },
    };
  }
}

function quoteValue(v: string): string {
  return /^[\p{L}\p{N}_.@-]+$/u.test(v) && !/^(AND|OR|NOT|TO)$/.test(v) && !v.startsWith('-') ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function requestHash(req: SearchRequest): string {
  const { cursor: _c, limit: _l, ...rest } = req;
  return createHash('sha256').update(JSON.stringify(rest)).digest('base64url').slice(0, 12);
}

function toFacets(
  f: ProviderFacets,
  templates: Map<string, { name: string }>,
  users: Map<string, { displayName: string }>,
  fields: CatalogField[],
): SearchFacets {
  const lab = (xs: { value: string; count: number }[], label: (v: string) => string): FacetValue[] => xs.map((x) => ({ value: x.value, label: label(x.value), count: x.count }));
  return {
    template: lab(f.template, (v) => templates.get(v)?.name ?? v),
    tag: lab(f.tag, (v) => v),
    status: lab(f.status, STATUS_LABEL),
    author: lab(f.author, (v) => users.get(v)?.displayName ?? 'Unknown user'),
    modified: lab(f.modified, (v) => MODIFIED_LABELS[v] ?? v),
    fields: f.fields
      .map((ff) => {
        const def = fields.find((x) => x.key === ff.key);
        if (!def) return null;
        return {
          key: ff.key,
          label: def.label,
          type: def.type as TemplateFieldType,
          values: lab(ff.values, (v) => (def.type === 'boolean' ? (v === 'true' ? 'Yes' : 'No') : v)),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null),
  };
}
