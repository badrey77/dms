import { Injectable } from '@nestjs/common';
import {
  newId,
  type CreateSavedSearch,
  type RunSavedSearch,
  type SavedSearch,
  type SavedSearchList,
  type SavedSearchListQuery,
  type SavedSearchQuery,
  type SavedSearchShare,
  type SearchResponse,
  type UpdateSavedSearch,
} from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { PrincipalsService } from '../iam/principals.service.js';
import { UsersService } from '../iam/users.service.js';
import { TenantDb } from '../platform/database.js';
import { FolderAccess } from '../repository/folder-access.js';
import { Rights } from '@dms/domain/rights';
import { AppError } from '../platform/errors.js';
import { SearchCompiler } from './search-compiler.js';
import { SearchService } from './search.service.js';

interface Row {
  id: string;
  owner_id: string;
  name: string;
  query: unknown;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = ['id', 'owner_id', 'name', 'query', 'row_version', 'created_at', 'updated_at'] as const;

/**
 * Saved searches (T5.05): a name and a query, private to the owner unless shared with users or groups. Only the
 * query is stored: running one always applies the rights of whoever runs it.
 */
@Injectable()
export class SavedSearchesService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly principals: PrincipalsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly search: SearchService,
    private readonly folders: FolderAccess,
  ) {}

  async list(q: SavedSearchListQuery): Promise<SavedSearchList> {
    const me = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      let query = this.visible(trx).select(COLUMNS.map((c) => `s.${c}` as const));
      if (q.scope === 'mine') query = query.where('s.owner_id', '=', me.userId);
      if (q.scope === 'shared') query = query.where('s.owner_id', '<>', me.userId);
      const rows = await query.orderBy((eb) => eb.fn('lower', [eb.ref('s.name')])).orderBy('s.id').limit(500).execute();
      return { items: await this.toDtos(trx, rows) };
    });
  }

  async get(id: string): Promise<SavedSearch> {
    return this.db.read(async (trx) => (await this.toDtos(trx, [await this.load(trx, id)]))[0]!);
  }

  async create(input: CreateSavedSearch): Promise<SavedSearch> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      await this.validateQuery(trx, input.query);
      await this.checkShares(trx, input.sharedWith ?? []);
      const id = newId();
      try {
        await trx
          .insertInto('saved_search')
          .values({ tenant_id: sql<string>`app_current_tenant()`, id, owner_id: me.userId, name: input.name, query: JSON.stringify(input.query) })
          .execute();
      } catch (e) {
        throw uniqueViolation(e) ? new AppError('NAME_CONFLICT', `You already have a saved search named "${input.name}"`) : e;
      }
      await this.replaceShares(trx, id, input.sharedWith ?? []);
      await this.audit.record(trx, { action: 'saved_search.created', resourceType: 'saved_search', resourceId: id, details: { name: input.name, query: input.query, sharedWith: input.sharedWith ?? [] } });
      return (await this.toDtos(trx, [await this.load(trx, id)]))[0]!;
    });
  }

  async update(id: string, input: UpdateSavedSearch, ifMatch: number | null): Promise<SavedSearch> {
    const me = this.ctx.requirePrincipal();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, true);
      if (row.owner_id !== me.userId) throw new AppError('FORBIDDEN', 'Only the owner can change a saved search');
      if (ifMatch !== null && ifMatch !== row.row_version) throw new AppError('VERSION_CONFLICT', 'The saved search changed; reload it');
      if (input.query) await this.validateQuery(trx, input.query);
      if (input.sharedWith) await this.checkShares(trx, input.sharedWith);
      try {
        await trx
          .updateTable('saved_search')
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.query !== undefined ? { query: JSON.stringify(input.query) } : {}),
            row_version: sql<number>`row_version + 1`,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', id)
          .execute();
      } catch (e) {
        throw uniqueViolation(e) ? new AppError('NAME_CONFLICT', `You already have a saved search named "${input.name}"`) : e;
      }
      if (input.sharedWith) await this.replaceShares(trx, id, input.sharedWith);
      await this.audit.record(trx, {
        action: 'saved_search.updated',
        resourceType: 'saved_search',
        resourceId: id,
        details: { name: input.name ?? row.name, changed: Object.keys(input), ...(input.sharedWith ? { sharedWith: input.sharedWith } : {}) },
      });
      return (await this.toDtos(trx, [await this.load(trx, id)]))[0]!;
    });
  }

  async remove(id: string): Promise<void> {
    const me = this.ctx.requirePrincipal();
    await this.db.tx(async (trx) => {
      const row = await this.load(trx, id, true);
      if (row.owner_id !== me.userId) throw new AppError('FORBIDDEN', 'Only the owner can delete a saved search');
      await trx.deleteFrom('saved_search').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'saved_search.deleted', resourceType: 'saved_search', resourceId: id, details: { name: row.name } });
    });
  }

  /** Runs the stored query with the **caller's** rights. */
  async run(id: string, body: RunSavedSearch): Promise<SearchResponse> {
    const row = await this.db.read((trx) => this.load(trx, id));
    const query = row.query as SavedSearchQuery;
    return this.search.search({ ...query, ...(body.cursor ? { cursor: body.cursor } : {}), ...(body.limit ? { limit: body.limit } : {}) }, { savedSearchId: id });
  }

  /** Saved searches the caller owns or that are shared with them (directly or through a group). */
  private visible(trx: Tx) {
    const me = this.ctx.requirePrincipal();
    const groups = [...(me.groupIds ?? [])];
    return trx.selectFrom('saved_search as s').where((eb) =>
      eb.or([
        eb('s.owner_id', '=', me.userId),
        eb.exists(
          eb
            .selectFrom('saved_search_share as sh')
            .select(sql`1`.as('one'))
            .whereRef('sh.saved_search_id', '=', 's.id')
            .where(
              sql<SqlBool>`((sh.principal_type = 'user' and sh.principal_id = ${me.userId}::uuid) or (sh.principal_type = 'group' and sh.principal_id = any(${sql.val(groups)}::uuid[])))`,
            ),
        ),
      ]),
    );
  }

  private async load(trx: Tx, id: string, forUpdate = false): Promise<Row> {
    let q = this.visible(trx).select(COLUMNS.map((c) => `s.${c}` as const)).where('s.id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new AppError('NOT_FOUND', 'Saved search not found');
    return row;
  }

  /** The stored query must parse and resolve now (unknown fields are rejected up front). */
  private async validateQuery(trx: Tx, query: SavedSearchQuery): Promise<void> {
    // A scope folder must exist and be readable now (404 otherwise, as for GET /search).
    if (query.folderId) await this.folders.load(trx, query.folderId, Rights.READ_META);
    const fields = await trx.selectFrom('template_field').select(['key', 'label', 'type', 'template_id', 'sort_order']).where('searchable', '=', true).where('retired', '=', false).execute();
    const templates = await trx.selectFrom('template').select(['id', 'key', 'name']).execute();
    await new SearchCompiler({
      templates,
      fields: fields.map((f) => ({ key: f.key, label: f.label, type: f.type, templateId: f.template_id, position: f.sort_order })),
      resolveUsers: async () => [],
    }).compile(query.q, query.filters, { fuzzy: query.fuzzy });
  }

  private async checkShares(trx: Tx, shares: readonly SavedSearchShare[]): Promise<void> {
    const missing = await this.principals.missing(
      trx,
      shares.map((s) => ({ type: s.principalType, id: s.principalId })),
    );
    if (missing.length) {
      throw new AppError('VALIDATION_FAILED', 'Unknown user or group in sharedWith', {
        errors: missing.map((m) => ({ path: 'sharedWith', message: `Unknown ${m.type} ${m.id}` })),
      });
    }
  }

  private async replaceShares(trx: Tx, id: string, shares: readonly SavedSearchShare[]): Promise<void> {
    await trx.deleteFrom('saved_search_share').where('saved_search_id', '=', id).execute();
    const unique = new Map(shares.map((s) => [`${s.principalType}:${s.principalId}`, s]));
    if (!unique.size) return;
    await trx
      .insertInto('saved_search_share')
      .values([...unique.values()].map((s) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), saved_search_id: id, principal_type: s.principalType, principal_id: s.principalId })))
      .execute();
  }

  private async toDtos(trx: Tx, rows: Row[]): Promise<SavedSearch[]> {
    if (!rows.length) return [];
    const me = this.ctx.requirePrincipal();
    const shares = await trx
      .selectFrom('saved_search_share')
      .select(['saved_search_id', 'principal_type', 'principal_id'])
      .where(sql<SqlBool>`saved_search_id = any(${sql.val(rows.map((r) => r.id))}::uuid[])`)
      .execute();
    const keys = shares.map((s) => ({ type: s.principal_type as 'user' | 'group', id: s.principal_id }));
    const principals = await this.principals.resolve(trx, keys);
    const owners = await this.users.summaries(trx, rows.map((r) => r.owner_id));
    return rows.map((r) => {
      const mine = r.owner_id === me.userId;
      return {
        id: r.id,
        name: r.name,
        query: r.query as SavedSearchQuery,
        owner: owners.get(r.owner_id) ?? { id: r.owner_id, displayName: 'Unknown user', email: null },
        mine,
        // Sharees see who else it is shared with only as far as the owner chose; the list is the owner's.
        sharedWith: shares.filter((s) => s.saved_search_id === r.id).map((s) => principals.get(`${s.principal_type}:${s.principal_id}`)!),
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
        rowVersion: r.row_version,
      };
    });
  }
}

function uniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}
