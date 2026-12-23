import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  newId,
  type CreateLegalHold,
  type HeldItemPage,
  type HoldScope,
  type LegalHold,
  type LegalHoldPage,
  type ListLegalHoldsQuery,
  type ReconcileAccepted,
  type ReleaseLegalHold,
  type UpdateLegalHold,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService, aclFilter } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { checkIfMatch, folderDisplayPaths } from '../repository/documents.service.js';
import { SearchService } from '../search/search.service.js';

export const LEGAL_HOLD_PERMISSION = 'records.legal_hold';

const COLS = ['id', 'name', 'description', 'scope', 'status', 'created_by', 'created_at', 'released_at', 'released_by', 'release_reason', 'reconciled_at', 'row_version'] as const;
interface HoldRow {
  id: string;
  name: string;
  description: string | null;
  scope: unknown;
  status: 'active' | 'released';
  created_by: string | null;
  created_at: Date;
  released_at: Date | null;
  released_by: string | null;
  release_reason: string | null;
  reconciled_at: Date | null;
  row_version: number;
}
const ListCursor = z.object({ t: z.string(), id: z.uuid() });
const ItemCursor = z.object({ t: z.string(), id: z.uuid() });

export interface HoldResult {
  item: LegalHold;
  etag: number;
}

/**
 * Legal holds (T14.04, D-25, CONC §2.7). `scope` = folders (recursive or not), saved searches and explicit documents.
 * `legal_hold_item` materialises the covered documents: synchronously when a hold is created, updated or reconciled, by
 * the `holds.reconcile` job (periodic, add-only: a document that leaves a held folder stays held until release) and by
 * the records consumer on document events. `document.legal_hold` is the derived flag. Guards (`record-guards.ts`) also
 * evaluate folder and document scopes live, so a document newly filed into a held folder is never unprotected.
 */
@Injectable()
export class HoldsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
    private readonly search: SearchService,
  ) {}

  // ---- API ----

  async list(q: ListLegalHoldsQuery): Promise<LegalHoldPage> {
    await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold' });
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    if (q.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    return this.db.read(async (trx) => {
      let sel = trx.selectFrom('legal_hold').select(COLS);
      if (q.status) sel = sel.where('status', '=', q.status);
      if (cursor) sel = sel.where(sql<boolean>`(created_at, id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`);
      const rows = (await sel.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.limit + 1).execute()) as HoldRow[];
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return { items: await this.toDtos(trx, page), nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.created_at.toISOString(), id: last.id }) : null };
    });
  }

  async get(id: string): Promise<HoldResult> {
    await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold', id });
    return this.db.read((trx) => this.load(trx, id));
  }

  async create(input: CreateLegalHold): Promise<HoldResult> {
    const me = (await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold' })).userId;
    return this.db.tx(async (trx) => {
      await this.validateScope(trx, input.scope);
      await this.assertNameFree(trx, input.name, null);
      const id = newId();
      await trx
        .insertInto('legal_hold')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id, name: input.name, description: input.description ?? null, scope: JSON.stringify(input.scope), created_by: me })
        .execute();
      const items = await this.reconcileHold(trx, id, { prune: false });
      await this.audit.record(trx, { action: 'legal_hold.created', resourceType: 'legal_hold', resourceId: id, details: { name: input.name, scope: scopeSummary(input.scope), items } });
      return this.load(trx, id);
    });
  }

  async update(id: string, ifMatch: string | undefined, input: UpdateLegalHold): Promise<HoldResult> {
    await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold', id });
    return this.db.tx(async (trx) => {
      const cur = await this.lock(trx, id);
      checkIfMatch(ifMatch, cur.row_version, 'legal hold');
      if (cur.status !== 'active') throw new AppError('INVALID_TRANSITION', 'A released legal hold cannot be changed');
      if (input.scope) await this.validateScope(trx, input.scope);
      if (input.name !== undefined) await this.assertNameFree(trx, input.name, id);
      await trx
        .updateTable('legal_hold')
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.scope ? { scope: JSON.stringify(input.scope) } : {}),
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', id)
        .execute();
      // A scope change re-materialises: items that left the scope are dropped, new ones added.
      const items = input.scope ? await this.reconcileHold(trx, id, { prune: true }) : null;
      await this.audit.record(trx, {
        action: 'legal_hold.updated',
        resourceType: 'legal_hold',
        resourceId: id,
        details: { name: input.name ?? cur.name, oldName: cur.name, ...(input.scope ? { scope: scopeSummary(input.scope), items } : {}) },
      });
      return this.load(trx, id);
    });
  }

  /** Releases the hold (reason required, audited); documents covered by no other active hold become deletable again. */
  async release(id: string, ifMatch: string | undefined, input: ReleaseLegalHold): Promise<HoldResult> {
    const me = (await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold', id })).userId;
    return this.db.tx(async (trx) => {
      const cur = await this.lock(trx, id);
      if (ifMatch !== undefined) checkIfMatch(ifMatch, cur.row_version, 'legal hold');
      if (cur.status !== 'active') throw new AppError('INVALID_TRANSITION', 'The legal hold is already released');
      await trx
        .updateTable('legal_hold')
        .set({ status: 'released', released_at: sql<Date>`now()`, released_by: me, release_reason: input.reason, row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .execute();
      const ids = (await trx.selectFrom('legal_hold_item').select('document_id').where('hold_id', '=', id).execute()).map((r) => r.document_id);
      await this.refreshFlags(trx, ids);
      await this.audit.record(trx, { action: 'legal_hold.released', resourceType: 'legal_hold', resourceId: id, details: { name: cur.name, reason: input.reason, items: ids.length } });
      return this.load(trx, id);
    });
  }

  /** Held documents, newest first. Only documents the caller may read are listed; `hidden` counts the others. */
  async items(id: string, page: { cursor?: string | undefined; limit: number }): Promise<HeldItemPage> {
    const principal = await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold', id });
    const cursor = page.cursor ? decodeCursor(page.cursor, ItemCursor) : null;
    if (page.cursor && !cursor) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
    return this.db.read(async (trx) => {
      await this.load(trx, id);
      const readable = await this.authz.readableAclIds(trx, this.authz.principalSetOf(principal));
      const seesCapture = this.authz.hasPermission(principal, 'capture.review');
      let q = trx
        .selectFrom('legal_hold_item as i')
        .innerJoin('document as d', 'd.id', 'i.document_id')
        .innerJoin('folder as f', 'f.id', 'd.folder_id')
        .select(['d.id', 'd.name', 'd.status', 'f.path as folder_path', 'i.source', 'i.added_at'])
        .where('i.hold_id', '=', id)
        .where(aclFilter('d.acl_id', readable))
        // Documents still in capture are visible to their uploader and reviewers only (same rule as lists).
        .where(sql<boolean>`(d.status not in ('captured', 'processing', 'review') or ${seesCapture} or d.created_by = ${principal.userId}::uuid)`);
      if (cursor) q = q.where(sql<boolean>`(i.added_at, d.id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`);
      const rows = await q.orderBy('i.added_at', 'desc').orderBy('d.id', 'desc').limit(page.limit + 1).execute();
      const pageRows = rows.slice(0, page.limit);
      const paths = await folderDisplayPaths(trx, pageRows.map((r) => r.folder_path as string));
      const total = (await trx.selectFrom('legal_hold_item').select(sql<number>`count(*)::int`.as('n')).where('hold_id', '=', id).executeTakeFirstOrThrow()).n;
      const visible = (
        await trx
          .selectFrom('legal_hold_item as i')
          .innerJoin('document as d', 'd.id', 'i.document_id')
          .select(sql<number>`count(*)::int`.as('n'))
          .where('i.hold_id', '=', id)
          .where(aclFilter('d.acl_id', readable))
          .executeTakeFirstOrThrow()
      ).n;
      const last = pageRows[pageRows.length - 1];
      return {
        items: pageRows.map((r) => ({ documentId: r.id, name: r.name, folderPath: paths.get(r.folder_path as string) ?? '/', status: r.status, source: r.source as 'folder' | 'search' | 'document', addedAt: r.added_at.toISOString() })),
        nextCursor: rows.length > page.limit && last ? encodeCursor({ t: last.added_at.toISOString(), id: last.id }) : null,
        total,
        hidden: Math.max(0, total - visible),
      };
    });
  }

  /** `POST /legal-holds/{id}/reconcile`: re-materialise now (add-only), e.g. after saved-search results changed. */
  async reconcile(id: string): Promise<ReconcileAccepted> {
    await this.authz.requirePermission(LEGAL_HOLD_PERMISSION, { type: 'legal_hold', id });
    return this.db.tx(async (trx) => {
      const cur = await this.lock(trx, id);
      if (cur.status !== 'active') throw new AppError('INVALID_TRANSITION', 'A released legal hold is not reconciled');
      const items = await this.reconcileHold(trx, id, { prune: false });
      await this.audit.record(trx, { action: 'legal_hold.reconciled', resourceType: 'legal_hold', resourceId: id, details: { name: cur.name, items } });
      return { queued: false, items };
    });
  }

  // ---- materialisation (also used by the worker) ----

  /**
   * Makes `legal_hold_item` match the hold's scope: adds missing documents and, with `prune`, drops the ones that left the scope.
   * Returns the number of items after. Idempotent.
   */
  async reconcileHold(trx: Tx, holdId: string, opts: { prune: boolean }): Promise<number> {
    const hold = (await trx.selectFrom('legal_hold').select(['id', 'scope', 'status']).where('id', '=', holdId).executeTakeFirst()) as { id: string; scope: HoldScope; status: string } | undefined;
    if (!hold || hold.status !== 'active') return 0;
    const scope = hold.scope;
    const searchIds: string[] = [];
    for (const s of scope.searches ?? []) {
      const ss = await trx.selectFrom('saved_search').select('query').where('id', '=', s.id).executeTakeFirst();
      if (ss) searchIds.push(...(await this.search.matchingDocumentIds(trx, ss.query as { q?: string; folderId?: string; filters?: never })));
    }
    const matching = sql`
      select d.id, 'folder'::text as source
        from document d join folder df on df.id = d.folder_id
       where d.deleted_at is null and d.status <> 'disposed'
         and exists (
           select 1
             from jsonb_array_elements(coalesce(${JSON.stringify(scope)}::jsonb -> 'folders', '[]'::jsonb)) sf
             join folder rf on rf.id = (sf ->> 'id')::uuid
            where df.id = rf.id or (coalesce((sf ->> 'recursive')::boolean, true) and df.path <@ rf.path))
      union
      select d.id, 'document' from document d
       where d.deleted_at is null and d.status <> 'disposed'
         and d.id in (select x::uuid from jsonb_array_elements_text(coalesce(${JSON.stringify(scope)}::jsonb -> 'documents', '[]'::jsonb)) x)
      union
      select d.id, 'search' from document d
       where d.deleted_at is null and d.status <> 'disposed' and d.id = any(${sql.val(searchIds)}::uuid[])`;
    const added = await sql<{ document_id: string }>`
      insert into legal_hold_item (tenant_id, id, hold_id, document_id, source)
      select app_current_tenant(), gen_random_uuid(), ${holdId}::uuid, m.id, min(m.source) from (${matching}) m group by m.id
      on conflict (tenant_id, hold_id, document_id) do nothing
      returning document_id`.execute(trx);
    let touched = added.rows.map((r) => r.document_id);
    if (opts.prune) {
      const removed = await sql<{ document_id: string }>`
        delete from legal_hold_item where hold_id = ${holdId}::uuid and document_id not in (select m.id from (${matching}) m)
        returning document_id`.execute(trx);
      touched = touched.concat(removed.rows.map((r) => r.document_id));
    }
    await this.refreshFlags(trx, touched);
    await trx.updateTable('legal_hold').set({ reconciled_at: sql<Date>`now()` }).where('id', '=', holdId).execute();
    return (await trx.selectFrom('legal_hold_item').select(sql<number>`count(*)::int`.as('n')).where('hold_id', '=', holdId).executeTakeFirstOrThrow()).n;
  }

  /** Reconciles every active hold (the periodic job; add-only). Returns documents newly held. */
  async reconcileAll(trx: Tx): Promise<{ holds: number; added: number }> {
    const holds = await trx.selectFrom('legal_hold').select('id').where('status', '=', 'active').orderBy('created_at').execute();
    let added = 0;
    for (const h of holds) {
      const before = (await trx.selectFrom('legal_hold_item').select(sql<number>`count(*)::int`.as('n')).where('hold_id', '=', h.id).executeTakeFirstOrThrow()).n;
      added += (await this.reconcileHold(trx, h.id, { prune: false })) - before;
    }
    return { holds: holds.length, added };
  }

  /** One document: add the missing items of the holds whose folder or document scope covers it (event consumer). */
  async reconcileDocument(trx: Tx, documentId: string): Promise<number> {
    const added = await sql<{ document_id: string }>`
      insert into legal_hold_item (tenant_id, id, hold_id, document_id, source)
      select app_current_tenant(), gen_random_uuid(), h.id, d.id,
             case when h.scope -> 'documents' ? d.id::text then 'document' else 'folder' end
        from legal_hold h
        join document d on d.id = ${documentId}::uuid and d.deleted_at is null and d.status <> 'disposed'
        join folder df on df.id = d.folder_id
       where h.status = 'active'
         and (h.scope -> 'documents' ? d.id::text
              or exists (
                select 1
                  from jsonb_array_elements(coalesce(h.scope -> 'folders', '[]'::jsonb)) sf
                  join folder rf on rf.id = (sf ->> 'id')::uuid
                 where df.id = rf.id or (coalesce((sf ->> 'recursive')::boolean, true) and df.path <@ rf.path)))
      on conflict (tenant_id, hold_id, document_id) do nothing
      returning document_id`.execute(trx);
    if (added.rows.length) await this.refreshFlags(trx, [documentId]);
    return added.rows.length;
  }

  /** `document.legal_hold` = the document has an item of an active hold. Only rows whose flag changes are written. */
  async refreshFlags(trx: Tx, documentIds: readonly string[]): Promise<void> {
    const ids = [...new Set(documentIds)];
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      await sql`
        update document d set legal_hold = x.held
          from (
            select s.id, exists (select 1 from legal_hold_item i join legal_hold h on h.id = i.hold_id and h.status = 'active' where i.document_id = s.id) as held
              from document s where s.id = any(${sql.val(chunk)}::uuid[])
          ) x
         where d.id = x.id and d.legal_hold is distinct from x.held`.execute(trx);
    }
  }

  // ---- internals ----

  private async validateScope(trx: Tx, scope: HoldScope): Promise<void> {
    const errors: { path: string; message: string }[] = [];
    const check = async (table: 'folder' | 'saved_search' | 'document', ids: string[], path: string) => {
      if (!ids.length) return;
      const found = new Set(
        (await sql<{ id: string }>`select id from ${sql.table(table)} where id = any(${sql.val(ids)}::uuid[]) ${table === 'saved_search' ? sql`` : sql`and deleted_at is null`}`.execute(trx)).rows.map((r) => r.id),
      );
      ids.forEach((id, i) => {
        if (!found.has(id)) errors.push({ path: `${path}[${i}]`, message: `Unknown ${table.replace('_', ' ')}` });
      });
    };
    await check('folder', scope.folders.map((f) => f.id), 'scope.folders');
    await check('saved_search', scope.searches.map((s) => s.id), 'scope.searches');
    await check('document', scope.documents, 'scope.documents');
    if (errors.length) throw new AppError('VALIDATION_FAILED', 'The legal hold scope references unknown items', { errors });
  }

  private async assertNameFree(trx: Tx, name: string, exceptId: string | null): Promise<void> {
    let q = trx.selectFrom('legal_hold').select('id').where(sql<boolean>`lower(name) = lower(${name})`).where('status', '=', 'active');
    if (exceptId) q = q.where('id', '<>', exceptId);
    if (await q.executeTakeFirst()) throw new AppError('NAME_CONFLICT', `An active legal hold named ${name} already exists`);
  }

  private async lock(trx: Tx, id: string): Promise<HoldRow> {
    const r = (await trx.selectFrom('legal_hold').select(COLS).where('id', '=', id).forUpdate().executeTakeFirst()) as HoldRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Legal hold not found');
    return r;
  }

  private async load(trx: Tx, id: string): Promise<HoldResult> {
    const r = (await trx.selectFrom('legal_hold').select(COLS).where('id', '=', id).executeTakeFirst()) as HoldRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Legal hold not found');
    return { item: (await this.toDtos(trx, [r]))[0]!, etag: r.row_version };
  }

  private async toDtos(trx: Tx, rows: HoldRow[]): Promise<LegalHold[]> {
    if (!rows.length) return [];
    const counts = new Map(
      (await sql<{ hold_id: string; n: number }>`select hold_id, count(*)::int as n from legal_hold_item where hold_id = any(${sql.val(rows.map((r) => r.id))}::uuid[]) group by 1`.execute(trx)).rows.map((r) => [r.hold_id, r.n]),
    );
    const scopes = rows.map((r) => normaliseScope(r.scope));
    const folderIds = [...new Set(scopes.flatMap((s) => s.folders.map((f) => f.id)))];
    const searchIds = [...new Set(scopes.flatMap((s) => s.searches.map((x) => x.id)))];
    const docIds = [...new Set(scopes.flatMap((s) => s.documents))];
    const folders = new Map((folderIds.length ? await trx.selectFrom('folder').select(['id', 'name', 'path']).where('id', 'in', folderIds).execute() : []).map((f) => [f.id, f]));
    const paths = await folderDisplayPaths(trx, [...folders.values()].map((f) => f.path as string));
    const searches = new Map((searchIds.length ? await trx.selectFrom('saved_search').select(['id', 'name']).where('id', 'in', searchIds).execute() : []).map((s) => [s.id, s.name]));
    const docs = new Map((docIds.length ? await trx.selectFrom('document').select(['id', 'name']).where('id', 'in', docIds).execute() : []).map((d) => [d.id, d.name]));
    const users = await this.users.summaries(trx, rows.flatMap((r) => [r.created_by, r.released_by]));
    return rows.map((r, i) => {
      const scope = scopes[i]!;
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        status: r.status,
        scope,
        scopeLabels: {
          folders: scope.folders.map((f) => ({ id: f.id, name: folders.get(f.id)?.name ?? '?', path: paths.get(folders.get(f.id)?.path as string) ?? '?', recursive: f.recursive })),
          searches: scope.searches.map((s) => ({ id: s.id, name: searches.get(s.id) ?? '?' })),
          documents: scope.documents.map((d) => ({ id: d, name: docs.get(d) ?? '?' })),
        },
        itemCount: counts.get(r.id) ?? 0,
        createdBy: r.created_by ? (users.get(r.created_by) ?? null) : null,
        createdAt: r.created_at.toISOString(),
        releasedAt: r.released_at?.toISOString() ?? null,
        releasedBy: r.released_by ? (users.get(r.released_by) ?? null) : null,
        releaseReason: r.release_reason,
        reconciledAt: r.reconciled_at?.toISOString() ?? null,
        rowVersion: r.row_version,
      };
    });
  }
}

function normaliseScope(raw: unknown): HoldScope {
  const s = (raw ?? {}) as Partial<HoldScope>;
  return { folders: (s.folders ?? []).map((f) => ({ id: f.id, recursive: f.recursive ?? true })), searches: s.searches ?? [], documents: s.documents ?? [] };
}

function scopeSummary(s: HoldScope): { folders: number; searches: number; documents: number } {
  return { folders: s.folders.length, searches: s.searches.length, documents: s.documents.length };
}
