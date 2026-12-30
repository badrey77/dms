import { Injectable } from '@nestjs/common';
import { sql, type Tx } from '@dms/db';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { Clock } from '../platform/clock.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { activeHoldsOf, frozenError, heldError } from '../repository/record-guards.js';

export const PURGE_PERMISSION = 'documents.purge';
/** Audit label of the devMS command line (the audit row's actor type is `system`). */
export const PURGE_CLI_ACTOR = 'system:devms-cli';

export interface PurgeResult {
  documentId: string;
  name: string;
  versionCount: number;
  bytes: number;
}

export interface PurgeOptions {
  /** When given, must equal the document's name exactly. */
  confirmName?: string | undefined;
  /** Command line: no request principal; audited as `system` with `details.actor = system:devms-cli`. */
  cli?: boolean;
}

/**
 * Permanent deletion of a document in the trash. The content goes through `purge_document_content` (migrations 0036/0037,
 * the function disposition uses); the document row stays as a hidden tombstone (`deleted_at` set, name overwritten), so
 * every route answers 404 while workflow, hold and disposition history keeps its foreign keys. Blobs are freed by the GC.
 *
 * Rights: `documents.purge` alone (tenant wide): no ACL entry on the document is needed, as for "empty trash".
 */
@Injectable()
export class PurgeService {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /** Throws 403 `PERMISSION_REQUIRED` unless the request principal holds `documents.purge`. */
  async assertAllowed(documentId?: string): Promise<void> {
    await this.authz.requirePermission(PURGE_PERMISSION, { type: 'document', ...(documentId ? { id: documentId } : {}) });
  }

  /** `POST /documents/{id}/purge`. */
  async purge(documentId: string, confirmName: string): Promise<PurgeResult> {
    await this.assertAllowed(documentId);
    return this.db.tx((trx) => this.purgeIn(trx, documentId, { confirmName }));
  }

  /** One item of "empty trash", run as the requester. */
  async purgeItem(documentId: string): Promise<PurgeResult> {
    await this.assertAllowed(documentId);
    return this.db.tx((trx) => this.purgeIn(trx, documentId, {}));
  }

  /** The command line (no principal: whoever runs it operates the server). */
  purgeFromCli(documentId: string, confirmName?: string): Promise<PurgeResult> {
    return this.db.tx((trx) => this.purgeIn(trx, documentId, { cli: true, confirmName }));
  }

  /** Every document of the tenant's trash that was trashed at least `olderThanDays` days ago, oldest first. */
  async trashedIds(trx: Tx, olderThanDays: number): Promise<string[]> {
    let q = trx.selectFrom('document').select('id').where('status', '=', 'trashed').where('deleted_at', 'is', null);
    // No time filter for 0: `trashed_at` is the database's clock, and "everything" must not depend on clock skew.
    if (olderThanDays > 0) {
      const before = new Date((await this.clock.now(trx)).getTime() - olderThanDays * 86_400_000);
      q = q.where('trashed_at', '<=', before);
    }
    return (await q.orderBy('trashed_at').orderBy('id').execute()).map((r) => r.id);
  }

  private async purgeIn(trx: Tx, documentId: string, opts: PurgeOptions): Promise<PurgeResult> {
    // The row lock is the one a hold insert and a restore take: whatever happened a moment ago is seen below.
    const doc = await trx
      .selectFrom('document')
      .select(['id', 'name', 'status', 'folder_id', 'is_record', 'legal_hold'])
      .where('id', '=', documentId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
    if (doc.status !== 'trashed') {
      throw new AppError('INVALID_TRANSITION', 'Only a document in the trash can be deleted permanently', { from: doc.status, to: 'purged' });
    }
    const holds = await activeHoldsOf(trx, doc.id, doc.folder_id);
    if (holds.length || doc.legal_hold) throw heldError(holds);
    if (doc.is_record) throw frozenError('delete');
    if (opts.confirmName !== undefined && opts.confirmName !== doc.name) {
      throw new AppError('CONFIRMATION_MISMATCH', 'Type the name of the document exactly');
    }

    const size = (
      await sql<{ n: string; bytes: string }>`select count(*)::text as n, coalesce(sum(size_bytes), 0)::text as bytes from document_version where document_id = ${doc.id}::uuid`.execute(trx)
    ).rows[0]!;
    await sql`select purge_document_content(${doc.id}::uuid)`.execute(trx);
    const actor: AuditActor | undefined = opts.cli ? { type: 'system', id: null } : undefined;
    const by = actor ? null : this.audit.actorFromContext().id;
    await sql`
      update document
         set name = 'purged', deleted_at = now(), purged_at = now(), purged_by = ${by}::uuid, template_id = null, processing_stage = null,
             failure_reason = null, retention_schedule_id = null, retention_source = null, retention_source_id = null,
             retention_start_at = null, disposition_due_at = null, row_version = row_version + 1
       where id = ${doc.id}::uuid`.execute(trx);
    const result: PurgeResult = { documentId: doc.id, name: doc.name, versionCount: Number(size.n), bytes: Number(size.bytes) };
    await this.audit.record(trx, {
      action: 'document.purged',
      resourceType: 'document',
      resourceId: doc.id,
      documentId: doc.id,
      details: { name: doc.name, folderId: doc.folder_id, versionCount: result.versionCount, bytes: result.bytes, ...(opts.cli ? { actor: PURGE_CLI_ACTOR } : {}) },
      ...(actor ? { actor } : {}),
    });
    return result;
  }
}
