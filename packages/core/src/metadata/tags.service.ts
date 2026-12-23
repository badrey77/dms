import { Injectable } from '@nestjs/common';
import { newId, type Tag, type TagList, type TagListQuery } from '@dms/contracts';
import { DocumentTagsChanged } from '@dms/contracts/events';
import { canEditMetadata } from '@dms/domain/lifecycle';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { DocumentAccessService } from '../repository/document-access.service.js';

/** Tags of a document, by name. */
export async function documentTags(trx: Tx, documentId: string): Promise<Tag[]> {
  const rows = await trx
    .selectFrom('document_tag as dt')
    .innerJoin('tag as t', 't.id', 'dt.tag_id')
    .select(['t.id', 't.name', 't.color'])
    .where('dt.document_id', '=', documentId)
    .orderBy((eb) => eb.fn('lower', [eb.ref('t.name')]))
    .execute();
  return rows;
}

/**
 * Tags (T4.03): a tenant-wide vocabulary (names unique case-insensitively). Autocomplete lists names only; usage
 * counts would reveal documents the caller cannot read.
 */
@Injectable()
export class TagsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: DocumentAccessService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /** `GET /tags?q=`: names starting with q first, then names containing it, each by name. */
  async list(q: TagListQuery): Promise<TagList> {
    this.ctx.requirePrincipal();
    const term = q.q?.trim() ?? '';
    return this.db.read(async (trx) => {
      let query = trx.selectFrom('tag').select(['id', 'name', 'color']).limit(q.limit);
      if (term) {
        query = query
          .where(sql<SqlBool>`strpos(lower(name), lower(${term})) > 0`)
          .orderBy(sql`starts_with(lower(name), lower(${term}))`, 'desc');
      }
      return { items: await query.orderBy((eb) => eb.fn('lower', [eb.ref('name')])).orderBy('id').execute() };
    });
  }

  /** `POST /tags`: creates the tag, or returns the existing one with that name (case-insensitive). */
  async create(input: { name: string; color?: string | null | undefined }): Promise<{ tag: Tag; created: boolean }> {
    this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const { tags, created } = await this.ensure(trx, [input.name], input.color ?? null);
      return { tag: tags[0]!, created: created.length > 0 };
    });
  }

  /** `PUT /documents/{id}/tags` (EDIT_META): the whole set, by name; unknown names are created. */
  async setDocumentTags(documentId: string, names: readonly string[]): Promise<{ tags: Tag[] }> {
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, documentId, Rights.EDIT_META, { forUpdate: true, version: 'none', guard: 'metadata' });
      if (!canEditMetadata(a.document.status)) throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot be changed`);
      const before = await documentTags(trx, documentId);
      const { tags: wanted } = await this.ensure(trx, names, null);
      const wantedIds = new Set(wanted.map((t) => t.id));
      const beforeIds = new Set(before.map((t) => t.id));
      const added = wanted.filter((t) => !beforeIds.has(t.id));
      const removed = before.filter((t) => !wantedIds.has(t.id));
      if (!added.length && !removed.length) return { tags: before };
      if (removed.length) {
        await trx
          .deleteFrom('document_tag')
          .where('document_id', '=', documentId)
          .where(sql<SqlBool>`tag_id = any(${sql.val(removed.map((t) => t.id))}::uuid[])`)
          .execute();
      }
      if (added.length) {
        const me = this.ctx.requirePrincipal().userId;
        await trx
          .insertInto('document_tag')
          .values(added.map((t) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), document_id: documentId, tag_id: t.id, added_by: me })))
          .execute();
      }
      const after = await documentTags(trx, documentId);
      const byName = (a: string, b: string) => a.localeCompare(b);
      const addedNames = added.map((t) => t.name).sort(byName);
      const removedNames = removed.map((t) => t.name).sort(byName);
      await this.audit.record(trx, {
        action: 'document.tags_changed',
        resourceType: 'document',
        resourceId: documentId,
        documentId,
        details: {
          added: addedNames,
          removed: removedNames,
          changes: [{ field: 'tags', label: 'Tags', type: null, before: before.map((t) => t.name), after: after.map((t) => t.name) }],
        },
      });
      await this.outbox.emit(trx, DocumentTagsChanged, { aggregateId: documentId, documentId, payload: { documentId, added: addedNames, removed: removedNames } });
      return { tags: after };
    });
  }

  /** The tags with these names (case-insensitive, deduplicated), creating the missing ones. */
  private async ensure(trx: Tx, names: readonly string[], color: string | null): Promise<{ tags: Tag[]; created: Tag[] }> {
    const unique = new Map<string, string>();
    for (const n of names) {
      const name = n.trim().replace(/\s+/g, ' ');
      if (name && !unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name);
    }
    if (!unique.size) return { tags: [], created: [] };
    const lower = [...unique.keys()];
    const find = () =>
      trx
        .selectFrom('tag')
        .select(['id', 'name', 'color'])
        .where(sql<SqlBool>`lower(name) = any(${sql.val(lower)}::text[])`)
        .execute();
    const existing = await find();
    const have = new Set(existing.map((t) => t.name.toLowerCase()));
    const missing = lower.filter((l) => !have.has(l));
    const created: Tag[] = [];
    if (missing.length) {
      const me = this.ctx.principal?.userId ?? null;
      const rows = await trx
        .insertInto('tag')
        .values(missing.map((l) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), name: unique.get(l)!, color: color?.toLowerCase() ?? null, created_by: me })))
        .onConflict((oc) => oc.doNothing())
        .returning(['id', 'name', 'color'])
        .execute();
      for (const t of rows) {
        created.push(t);
        await this.audit.record(trx, { action: 'tag.created', resourceType: 'tag', resourceId: t.id, details: { name: t.name } });
      }
    }
    const all = missing.length ? await find() : existing;
    const byLower = new Map(all.map((t) => [t.name.toLowerCase(), t]));
    return { tags: lower.map((l) => byLower.get(l)!).filter(Boolean), created };
  }
}
