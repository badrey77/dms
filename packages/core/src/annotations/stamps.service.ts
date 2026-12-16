import { Injectable } from '@nestjs/common';
import { newId, type CreateStamp, type Stamp, type StampList, type UpdateStamp } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { isUniqueViolation } from '../repository/folders.service.js';
import { checkIfMatch } from '../repository/documents.service.js';

const COLUMNS = ['id', 'label', 'color', 'sort_order', 'created_at', 'updated_at', 'row_version'] as const;
interface Row {
  id: string;
  label: string;
  color: string;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
  row_version: number;
}

/**
 * Stamp catalogue (T6.02): readable by every signed-in user, managed with `admin.stamps`. Annotations keep a
 * snapshot of the label and colour, so renaming or deleting a stamp never changes stamped documents.
 */
@Injectable()
export class StampsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<StampList> {
    this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const rows = await trx.selectFrom('stamp').select(COLUMNS).orderBy('sort_order').orderBy(sql`lower(label)`).orderBy('id').limit(500).execute();
      return { items: rows.map(toDto) };
    });
  }

  async create(input: CreateStamp): Promise<Stamp> {
    const me = (await this.authz.requirePermission('admin.stamps', { type: 'stamp' })).userId;
    return this.db.tx(async (trx) => {
      const id = newId();
      try {
        const max = await trx.selectFrom('stamp').select(sql<number>`coalesce(max(sort_order), 0)::int`.as('m')).executeTakeFirstOrThrow();
        await trx
          .insertInto('stamp')
          .values({ tenant_id: sql<string>`app_current_tenant()`, id, label: input.label, color: input.color, sort_order: input.sortOrder ?? max.m + 10, created_by: me })
          .execute();
      } catch (e) {
        throw nameConflict(e, input.label);
      }
      await this.audit.record(trx, { action: 'stamp.created', resourceType: 'stamp', resourceId: id, details: { label: input.label, color: input.color } });
      return toDto(await this.load(trx, id));
    });
  }

  async update(id: string, ifMatch: string | undefined, input: UpdateStamp): Promise<Stamp> {
    await this.authz.requirePermission('admin.stamps', { type: 'stamp', id });
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, true);
      checkIfMatch(ifMatch, row.row_version, 'stamp');
      try {
        await trx
          .updateTable('stamp')
          .set({
            ...(input.label !== undefined ? { label: input.label } : {}),
            ...(input.color !== undefined ? { color: input.color } : {}),
            ...(input.sortOrder !== undefined ? { sort_order: input.sortOrder } : {}),
            row_version: sql<number>`row_version + 1`,
          })
          .where('id', '=', id)
          .execute();
      } catch (e) {
        throw nameConflict(e, input.label ?? row.label);
      }
      await this.audit.record(trx, { action: 'stamp.updated', resourceType: 'stamp', resourceId: id, details: { label: row.label, changed: Object.keys(input), before: { label: row.label, color: row.color } } });
      return toDto(await this.load(trx, id));
    });
  }

  async remove(id: string): Promise<void> {
    await this.authz.requirePermission('admin.stamps', { type: 'stamp', id });
    await this.db.tx(async (trx) => {
      const row = await this.load(trx, id, true);
      await trx.deleteFrom('stamp').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'stamp.deleted', resourceType: 'stamp', resourceId: id, details: { label: row.label } });
    });
  }

  private async load(trx: Tx, id: string, forUpdate = false): Promise<Row> {
    let q = trx.selectFrom('stamp').select(COLUMNS).where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new AppError('NOT_FOUND', 'Stamp not found');
    return row;
  }
}

function nameConflict(e: unknown, label: string): unknown {
  return isUniqueViolation(e, 'stamp_label_uq') ? new AppError('NAME_CONFLICT', `A stamp named "${label}" already exists`) : e;
}

function toDto(r: Row): Stamp {
  return { id: r.id, label: r.label, color: r.color, sortOrder: r.sort_order, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(), rowVersion: r.row_version };
}
