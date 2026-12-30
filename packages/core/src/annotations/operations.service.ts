import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EMPTY_TRASH_CONFIRMATION, newId, type CreateOperation, type EmptyTrash, type Operation, type OperationAccepted, type OperationStatus } from '@dms/contracts';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import { defineQueue, type JobQueue } from '@dms/queue';
import type { Principal } from '@dms/auth';
import { AuditService } from '../audit/audit.service.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { RequestContext } from '../context/request-context.js';
import { PrincipalDirectory } from '../iam/principal-directory.service.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import { FolderAccess } from '../repository/folder-access.js';
import { PurgeService } from '../records/purge.service.js';
import { DocumentsService } from '../repository/documents.service.js';
import { TenantDirectory } from '../tenancy/tenant-directory.service.js';

/** Payload: only the id; the operation row holds the rest. Tenant queue (`tenantId` on the job). */
export const OPERATION_RUN = defineQueue<{ operationId: string }>('operation.run', { retryLimit: 3, retryDelay: 10, expireInSeconds: 30 * 60 });

const log = new Logger('OperationsService');

interface OpRow {
  id: string;
  requester_id: string;
  type: string;
  target_folder_id: string | null;
  status: string;
  total: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}
const OP_COLUMNS = ['id', 'requester_id', 'type', 'target_folder_id', 'status', 'total', 'created_at', 'started_at', 'finished_at'] as const;

/**
 * Bulk operations (T6.03): `create` stores the operation and its items and enqueues `operation.run` in the same
 * transaction; the worker runs each item through the single-document service (same rights, locks, legal hold and
 * audit as the single routes; `If-Match: *`). Only the requester can read an operation (404 for everyone else).
 */
@Injectable()
export class OperationsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly database: DatabaseService,
    private readonly folders: FolderAccess,
    private readonly documents: DocumentsService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
    private readonly directory: PrincipalDirectory,
    private readonly tenants: TenantDirectory,
    private readonly purges: PurgeService,
    @Optional() @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue | undefined,
  ) {}

  async create(input: CreateOperation): Promise<OperationAccepted> {
    const me = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    const queue = this.queue;
    const ids = [...new Set(input.documentIds)];
    await queue.createQueue(OPERATION_RUN);
    return this.db.tx(async (trx) => {
      // Fail fast on an unusable target; every item re-checks its own rights when it runs.
      if (input.type === 'move') await this.folders.load(trx, input.targetFolderId!, Rights.CREATE);
      const id = newId();
      await trx
        .insertInto('operation')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id, requester_id: me, type: input.type, target_folder_id: input.targetFolderId ?? null, total: ids.length })
        .execute();
      await trx
        .insertInto('operation_item')
        .values(ids.map((documentId, ordinal) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), operation_id: id, ordinal, document_id: documentId })))
        .execute();
      await this.audit.record(trx, {
        action: 'operation.created',
        resourceType: 'operation',
        resourceId: id,
        details: { type: input.type, total: ids.length, ...(input.targetFolderId ? { targetFolderId: input.targetFolderId } : {}) },
      });
      await queue.send(OPERATION_RUN, { operationId: id }, { tenantId, userId: me, tx: trx });
      return { id, status: 'queued' as const };
    });
  }

  /**
   * `POST /trash/purge`: a `purge` operation over the whole trash of the tenant (permission `documents.purge`). Records and held
   * documents fail item by item and stay. An empty trash gives an operation without items.
   */
  async createPurge(input: EmptyTrash): Promise<OperationAccepted> {
    await this.purges.assertAllowed();
    if (input.confirm !== EMPTY_TRASH_CONFIRMATION) throw new AppError('CONFIRMATION_MISMATCH', `Type "${EMPTY_TRASH_CONFIRMATION}" to confirm`);
    const me = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    if (!this.queue) throw new AppError('SERVICE_UNAVAILABLE', 'The job queue is not available');
    const queue = this.queue;
    await queue.createQueue(OPERATION_RUN);
    return this.db.tx(async (trx) => {
      const ids = await this.purges.trashedIds(trx, input.olderThanDays);
      const id = newId();
      await trx.insertInto('operation').values({ tenant_id: sql<string>`app_current_tenant()`, id, requester_id: me, type: 'purge', target_folder_id: null, total: ids.length }).execute();
      for (let from = 0; from < ids.length; from += 1000) {
        await trx
          .insertInto('operation_item')
          .values(ids.slice(from, from + 1000).map((documentId, i) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), operation_id: id, ordinal: from + i, document_id: documentId })))
          .execute();
      }
      await this.audit.record(trx, { action: 'operation.created', resourceType: 'operation', resourceId: id, details: { type: 'purge', total: ids.length, olderThanDays: input.olderThanDays } });
      await queue.send(OPERATION_RUN, { operationId: id }, { tenantId, userId: me, tx: trx });
      return { id, status: 'queued' as const };
    });
  }

  async get(id: string): Promise<Operation> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.read(async (trx) => {
      const op = await trx.selectFrom('operation').select(OP_COLUMNS).where('id', '=', id).where('requester_id', '=', me).executeTakeFirst();
      if (!op) throw new AppError('NOT_FOUND', 'Operation not found');
      return toDto(op, await loadItems(trx, id));
    });
  }

  /**
   * Worker entry point (`operation.run`): runs every pending item as the requester. Safe to retry: finished items
   * are skipped and the counts are recomputed from the items.
   */
  async run(tenantId: string, operationId: string): Promise<void> {
    const tenant = await this.tenants.byId(tenantId);
    if (!tenant) throw new AppError('TENANT_NOT_FOUND');
    const started = await this.database.db.tx({ tenantId }, async (trx) => {
      const op = await trx.selectFrom('operation').select(OP_COLUMNS).where('id', '=', operationId).forUpdate().executeTakeFirst();
      if (!op || !['queued', 'running'].includes(op.status)) return null;
      await trx.updateTable('operation').set({ status: 'running', started_at: sql<Date>`coalesce(started_at, now())` }).where('id', '=', operationId).execute();
      const principal = await this.principalOf(trx, tenantId, op.requester_id);
      const pending = await trx.selectFrom('operation_item').select(['id', 'document_id']).where('operation_id', '=', operationId).where('status', '=', 'pending').orderBy('ordinal').execute();
      return { op, principal, pending };
    });
    if (!started) return;
    const { op, principal, pending } = started;
    if (!principal) {
      for (const item of pending) await this.finishItem(tenantId, operationId, item.id, 'failed', 'FORBIDDEN', 'The requester can no longer act');
    } else {
      await this.ctx.runForTenant(
        tenant,
        async () => {
          for (const item of pending) {
            try {
              if (op.type === 'move') await this.documents.move(item.document_id, '*', op.target_folder_id!);
              else if (op.type === 'purge') await this.purges.purgeItem(item.document_id);
              else await this.documents.trash(item.document_id, '*');
              await this.finishItem(tenantId, operationId, item.id, 'done');
            } catch (e) {
              const [code, message] = e instanceof AppError ? [e.code, e.detail ?? e.code] : ['INTERNAL', 'Unexpected error'];
              if (!(e instanceof AppError)) log.error(`operation ${operationId} item ${item.document_id}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
              await this.finishItem(tenantId, operationId, item.id, 'failed', code, message);
            }
          }
        },
        principal,
      );
    }
    const counts = await this.database.db.tx({ tenantId }, async (trx) => {
      const c = await countItems(trx, operationId);
      const status: OperationStatus = c.failed === 0 ? 'done' : c.done === 0 ? 'failed' : 'partial';
      await trx.updateTable('operation').set({ status, done_count: c.done, failed_count: c.failed, finished_at: sql<Date>`now()` }).where('id', '=', operationId).execute();
      return { ...c, status };
    });
    await this.ctx.runForTenant(
      tenant,
      () => this.database.db.tx({ tenantId, userId: op.requester_id }, (trx) => this.audit.record(trx, { action: 'operation.completed', resourceType: 'operation', resourceId: operationId, details: { type: op.type, ...counts } })),
      principal ?? undefined,
    );
  }

  private async principalOf(trx: Tx, tenantId: string, userId: string): Promise<Principal | null> {
    const [user, attrs] = await Promise.all([this.users.findById(trx, userId), this.directory.load(trx, tenantId, userId)]);
    if (!user || !attrs || attrs.status !== 'active') return null;
    return { tenantId, userId, displayName: user.displayName, email: user.email, via: 'bearer', groupIds: attrs.groupIds, roleIds: attrs.roleIds, permissions: [...attrs.permissions] };
  }

  private async finishItem(tenantId: string, operationId: string, itemId: string, status: 'done' | 'failed', code: string | null = null, message: string | null = null): Promise<void> {
    await this.database.db.tx({ tenantId }, async (trx) => {
      await trx.updateTable('operation_item').set({ status, error_code: code, error_message: message?.slice(0, 500) ?? null }).where('id', '=', itemId).execute();
      const c = await countItems(trx, operationId);
      await trx.updateTable('operation').set({ done_count: c.done, failed_count: c.failed }).where('id', '=', operationId).execute();
    });
  }
}

async function countItems(trx: Tx, operationId: string): Promise<{ done: number; failed: number; pending: number }> {
  const r = await trx
    .selectFrom('operation_item')
    .select([
      sql<number>`count(*) filter (where status = 'done')::int`.as('done'),
      sql<number>`count(*) filter (where status = 'failed')::int`.as('failed'),
      sql<number>`count(*) filter (where status = 'pending')::int`.as('pending'),
    ])
    .where('operation_id', '=', operationId)
    .executeTakeFirstOrThrow();
  return r;
}

async function loadItems(trx: Tx, operationId: string) {
  return trx.selectFrom('operation_item').select(['document_id', 'status', 'error_code', 'error_message']).where('operation_id', '=', operationId).orderBy('ordinal').execute();
}

function toDto(op: OpRow, items: Awaited<ReturnType<typeof loadItems>>): Operation {
  const done = items.filter((i) => i.status === 'done').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  return {
    id: op.id,
    type: op.type as Operation['type'],
    status: op.status as OperationStatus,
    targetFolderId: op.target_folder_id,
    counts: { total: op.total, done, failed, pending: items.length - done - failed },
    items: items.map((i) => ({ documentId: i.document_id, status: i.status as 'pending' | 'done' | 'failed', errorCode: i.error_code, message: i.error_message })),
    createdAt: op.created_at.toISOString(),
    startedAt: op.started_at?.toISOString() ?? null,
    finishedAt: op.finished_at?.toISOString() ?? null,
  };
}
