import { Injectable } from '@nestjs/common';
import type { DocumentRecords, EventEnvelope } from '@dms/contracts';
import { ifMatchSatisfied } from '@dms/contracts';
import { Rights } from '@dms/domain/rights';
import { type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { Clock } from '../platform/clock.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { DocumentAccessService } from '../repository/document-access.service.js';
import { DocumentsService, type DocumentResult, folderDisplayPaths } from '../repository/documents.service.js';
import { DocumentLifecycleService } from '../repository/lifecycle.service.js';
import { activeHoldsOf, documentActions } from '../repository/record-guards.js';
import { HoldsService } from './holds.service.js';
import { RECORDS_ADMIN_PERMISSION, RetentionService } from './retention.service.js';

/** Events after which the retention clock and the holds of a document are re-evaluated (the `records` outbox consumer). */
export const RECORDS_EVENT_TYPES = [
  'document.captured',
  'document.filed',
  'document.activated',
  'document.moved',
  'document.restored',
  'document.template_changed',
  'document.record_declared',
  'folder.moved',
] as const;

/** Declare record (T14.03) and the Records tab (T14.02). */
@Injectable()
export class RecordsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly access: DocumentAccessService,
    private readonly documents: DocumentsService,
    private readonly lifecycle: DocumentLifecycleService,
    private readonly users: UsersService,
    private readonly retention: RetentionService,
    private readonly holds: HoldsService,
    private readonly clock: Clock,
  ) {}

  /** `GET /documents/{id}/records`: READ_META. */
  async info(id: string): Promise<DocumentRecords> {
    const principal = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      const d = a.document;
      const row = await trx
        .selectFrom('document')
        .select(['declared_at', 'declared_by', 'retention_schedule_id', 'retention_source', 'retention_source_id', 'retention_start_at', 'disposition_due_at', 'retention_computed_at'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const holds = await activeHoldsOf(trx, d.id, d.folderId);
      const users = await this.users.summaries(trx, [row.declared_by]);
      let retention: DocumentRecords['retention'] = null;
      if (row.retention_schedule_id && row.retention_source && row.retention_source_id) {
        const s = await trx.selectFrom('retention_schedule').select(['id', 'code', 'name', 'trigger_event', 'period', 'action', 'approval_required']).where('id', '=', row.retention_schedule_id).executeTakeFirstOrThrow();
        retention = {
          schedule: { id: s.id, code: s.code, name: s.name, trigger: s.trigger_event as 'created', period: s.period, action: s.action as 'destroy', approvalRequired: s.approval_required },
          source: { type: row.retention_source as 'document', id: row.retention_source_id, name: await this.sourceName(trx, row.retention_source, row.retention_source_id) },
          startAt: row.retention_start_at?.toISOString() ?? null,
          dueAt: row.disposition_due_at?.toISOString() ?? null,
          awaitingTrigger: row.retention_start_at === null,
          computedAt: row.retention_computed_at?.toISOString() ?? null,
        };
      }
      const manage = (a.mask & Rights.MANAGE_RECORDS) !== 0;
      return {
        documentId: id,
        status: d.status,
        isRecord: d.isRecord,
        declaredAt: row.declared_at?.toISOString() ?? null,
        declaredBy: row.declared_by ? (users.get(row.declared_by) ?? null) : null,
        retention,
        holds,
        actions: documentActions(d.isRecord, holds, d.status),
        canDeclare: manage && d.status === 'active' && !d.isRecord,
        canAssign: manage && this.authz.hasPermission(principal, RECORDS_ADMIN_PERMISSION),
      };
    });
  }

  /**
   * `POST /documents/{id}/declare-record` (manageRecords): `active -> retained`, content and metadata frozen, retention clock
   * (re)started for a `declared` trigger. There is no undeclare: a record leaves the state only through disposition (D-25).
   * Idempotent for a record; 409 INVALID_TRANSITION unless active; 409 DOCUMENT_LOCKED when someone else holds the checkout.
   */
  async declare(id: string, ifMatch: string | undefined, input: { reason?: string | undefined }): Promise<DocumentResult> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META | Rights.MANAGE_RECORDS, { forUpdate: true, ignoreLock: true, version: 'none' });
      if (a.document.isRecord) return this.documents.toResult(trx, a);
      if (ifMatch !== undefined) {
        const ok = ifMatchSatisfied(ifMatch, a.document.rowVersion);
        if (!ok) throw new AppError('VERSION_CONFLICT', 'The document changed since you loaded it', { currentRowVersion: a.document.rowVersion });
      }
      if (a.document.status !== 'active') {
        throw new AppError('INVALID_TRANSITION', `Only an active document can be declared a record (status ${a.document.status})`, { from: a.document.status, to: 'retained' });
      }
      if (a.lock && a.lock.lockedBy !== me) {
        throw new AppError('DOCUMENT_LOCKED', 'The document is checked out by someone else', { lockedBy: a.lock.lockedBy });
      }
      if (a.lock) await trx.deleteFrom('document_lock').where('document_id', '=', id).execute();
      const now = await this.clock.now(trx);
      await this.lifecycle.transition(trx, id, 'retained', { details: { name: a.document.name, ...(input.reason ? { reason: input.reason } : {}) } });
      await trx.updateTable('document').set({ is_record: true, declared_at: now, declared_by: me }).where('id', '=', id).execute();
      await this.retention.recomputeDocuments(trx, [id]);
      return this.documents.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' }));
    });
  }

  /** The `records` outbox consumer: recompute the clock, add hold items (idempotent). */
  async handleEvent(trx: Tx, env: EventEnvelope): Promise<void> {
    if (env.type === 'folder.moved') {
      const folderId = (env.payload as { folderId?: string } | undefined)?.folderId;
      if (folderId) await this.retention.recompute(trx, { kind: 'folder', id: folderId });
      await this.holds.reconcileAll(trx);
      return;
    }
    const documentId = env.documentId ?? (env.payload as { documentId?: string } | undefined)?.documentId ?? env.aggregate?.id;
    if (!documentId) return;
    await this.retention.recomputeDocuments(trx, [documentId]);
    await this.holds.reconcileDocument(trx, documentId);
  }

  private async sourceName(trx: Tx, type: string, id: string): Promise<string | null> {
    if (type === 'document') return (await trx.selectFrom('document').select('name').where('id', '=', id).executeTakeFirst())?.name ?? null;
    if (type === 'template') return (await trx.selectFrom('template').select('name').where('id', '=', id).executeTakeFirst())?.name ?? null;
    const f = await trx.selectFrom('folder').select(['name', 'path']).where('id', '=', id).executeTakeFirst();
    if (!f) return null;
    return (await folderDisplayPaths(trx, [f.path as string])).get(f.path as string) ?? f.name;
  }
}
