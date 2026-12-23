import { Injectable } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { DocumentCaptured, DocumentUnlocked, DocumentVersionCreated } from '@dms/contracts/events';
import { canAddVersion, type DocumentStatus } from '@dms/domain/lifecycle';
import { sql, type Tx } from '@dms/db';
import { applyCapturedMetadata } from '../metadata/captured-values.js';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { frozenError } from './record-guards.js';
import { AppError } from '../platform/errors.js';
import { OutboxService } from '../platform/outbox.service.js';
import type {
  CoreIngestPort,
  FileFromIngestInput,
  ApplyCapturedMetadataInput,
  RecordPageCountInput,
  RegisterFromIngestInput,
  RegisterFromIngestResult,
  RequestTransitionInput,
} from './core-ingest.port.js';
import { selectLock } from './document-access.service.js';
import { DocumentFiledHooks } from './filed-hooks.js';
import { DocumentLifecycleService } from './lifecycle.service.js';

const SYSTEM: AuditActor = { type: 'system', id: null };
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * CoreIngestPort (T1.06): how the pipeline creates and advances repository state, always inside the stage's
 * tenant transaction. Every method is idempotent on the ingest job id; `registerFromIngest` also under concurrent
 * replay (a transaction-scoped advisory lock on the job id serializes duplicates, which then see the first result).
 */
@Injectable()
export class CoreIngestService implements CoreIngestPort {
  constructor(
    private readonly lifecycle: DocumentLifecycleService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly filedHooks: DocumentFiledHooks,
  ) {}

  async registerFromIngest(trx: Tx, input: RegisterFromIngestInput): Promise<RegisterFromIngestResult> {
    const sha = input.original.blobSha256.toLowerCase();
    if (!SHA256_HEX.test(sha)) throw new AppError('VALIDATION_FAILED', 'original.blobSha256 must be 64 hex characters');
    await sql`select pg_advisory_xact_lock(hashtextextended(${`dms.register:${input.ingestJobId}`}, 0))`.execute(trx);
    const existing = await trx
      .selectFrom('document_version')
      .select(['id', 'document_id', 'version_no'])
      .where('ingest_job_id', '=', input.ingestJobId)
      .executeTakeFirst();
    if (existing) return { documentId: existing.document_id, versionId: existing.id, versionNo: existing.version_no, created: false };

    const actor: AuditActor = { type: 'user', id: input.submittedBy };
    const versionId = newId();
    const versionRow = {
      tenant_id: sql<string>`app_current_tenant()`,
      id: versionId,
      original_blob_sha256: sha,
      mime: input.original.mime,
      size_bytes: input.original.sizeBytes,
      original_filename: input.original.originalFilename,
      page_count: input.original.pageCount,
      comment: input.comment?.trim() || null,
      ingest_job_id: input.ingestJobId,
      created_by: input.submittedBy,
    };

    if (input.target.kind === 'folder') {
      const folder = await trx
        .selectFrom('folder')
        .select(['id', 'acl_id'])
        .where('id', '=', input.target.folderId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!folder) throw new AppError('NOT_FOUND', 'Target folder not found');
      const name = documentName(input.target.name, input.original.originalFilename);
      const documentId = newId();
      await trx
        .insertInto('document')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id: documentId,
          folder_id: folder.id,
          name,
          status: 'captured',
          current_version_id: versionId,
          acl_id: folder.acl_id,
          acl_inherited: true,
          created_by: input.submittedBy,
          ingest_job_id: input.ingestJobId,
        })
        .execute();
      await trx.insertInto('document_version').values({ ...versionRow, document_id: documentId, version_no: 1, source: 'ingest' }).execute();
      await this.audit.record(trx, {
        action: 'document.created',
        resourceType: 'document',
        resourceId: documentId,
        documentId,
        versionNo: 1,
        details: { name, folderId: folder.id, filename: input.original.originalFilename, ingestJobId: input.ingestJobId },
        actor,
      });
      await this.outbox.emit(trx, DocumentCaptured, {
        aggregateId: documentId,
        documentId,
        payload: { documentId, folderId: folder.id, versionId, versionNo: 1, ingestJobId: input.ingestJobId, rowVersion: 0 },
        actor,
      });
      return { documentId, versionId, versionNo: 1, created: true };
    }

    // New version n+1 on a checked-out document (check-in, D-03): release the lock in the same transaction.
    const documentId = input.target.documentId;
    const doc = await trx
      .selectFrom('document')
      .select(['status', 'is_record'])
      .where('id', '=', documentId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!doc) throw new AppError('NOT_FOUND', 'Target document not found');
    if (doc.is_record) throw frozenError('content');
    if (!canAddVersion(doc.status)) throw new AppError('INVALID_TRANSITION', `A document in status ${doc.status} cannot get a new version`);
    const lock = await selectLock(trx, documentId);
    if (lock && lock.lockedBy !== input.submittedBy) {
      throw new AppError('DOCUMENT_LOCKED', 'The document is checked out by someone else', { lockedBy: lock.lockedBy });
    }
    const max = await trx
      .selectFrom('document_version')
      .select((eb) => eb.fn.max<number>('version_no').as('n'))
      .where('document_id', '=', documentId)
      .executeTakeFirst();
    const versionNo = (max?.n ?? 0) + 1;
    await trx.insertInto('document_version').values({ ...versionRow, document_id: documentId, version_no: versionNo, source: 'checkin' }).execute();
    const upd = await trx
      .updateTable('document')
      .set({ current_version_id: versionId, row_version: sql<number>`row_version + 1` })
      .where('id', '=', documentId)
      .returning('row_version')
      .executeTakeFirstOrThrow();
    const released = await trx.deleteFrom('document_lock').where('document_id', '=', documentId).returning('locked_by').execute();
    await this.audit.record(trx, {
      action: 'document.checked_in',
      resourceType: 'document',
      resourceId: documentId,
      documentId,
      versionNo,
      details: { ...(versionRow.comment ? { comment: versionRow.comment } : {}), filename: input.original.originalFilename, ingestJobId: input.ingestJobId },
      actor,
    });
    await this.outbox.emit(trx, DocumentVersionCreated, {
      aggregateId: documentId,
      documentId,
      payload: { documentId, versionId, versionNo, source: 'checkin', ingestJobId: input.ingestJobId, rowVersion: upd.row_version },
      actor,
    });
    for (const r of released) {
      await this.outbox.emit(trx, DocumentUnlocked, { aggregateId: documentId, documentId, payload: { documentId, previousHolder: r.locked_by, reason: 'checked_in' }, actor });
    }
    return { documentId, versionId, versionNo, created: true };
  }

  async fileFromIngest(trx: Tx, input: FileFromIngestInput): Promise<void> {
    const doc = await this.lockDocument(trx, input.documentId);
    if (doc.ingest_job_id !== input.ingestJobId) {
      // new_version job (D-10 amendment 3): status untouched; the job is simply complete.
      if (doc.processing_stage !== null) await clearStage(trx, input.documentId);
      return;
    }
    let status: DocumentStatus = doc.status;
    if (status === 'captured') status = (await this.lifecycle.transition(trx, input.documentId, 'processing', { stage: 'file', actor: SYSTEM })).to;
    if (status === 'processing' || status === 'review') status = (await this.lifecycle.transition(trx, input.documentId, 'filed', { actor: SYSTEM })).to;
    // D-10 amendment 2: an auto-start rule may take the document into a workflow; otherwise filed → active in the same transaction.
    if (status === 'filed' && !(await this.filedHooks.run(trx, input.documentId))) await this.lifecycle.transition(trx, input.documentId, 'active', { actor: SYSTEM });
    else if (status === 'failed') throw new AppError('INVALID_TRANSITION', 'A failed document cannot be filed');
    // Any later status: replay after filing, nothing to do.
  }

  async requestTransition(trx: Tx, input: RequestTransitionInput): Promise<void> {
    const doc = await this.lockDocument(trx, input.documentId);
    const stage = input.stage ?? null;
    if (doc.ingest_job_id !== input.ingestJobId) {
      // new_version job: never changes status; show the stage, record a failure.
      if (input.to === 'processing') {
        if (doc.processing_stage !== stage) await trx.updateTable('document').set({ processing_stage: stage }).where('id', '=', input.documentId).execute();
      } else {
        if (doc.processing_stage !== null) await clearStage(trx, input.documentId);
        await this.audit.record(trx, {
          action: 'document.version_processing_failed',
          resourceType: 'document',
          resourceId: input.documentId,
          documentId: input.documentId,
          details: { ingestJobId: input.ingestJobId, ...(input.reason ? { reason: input.reason } : {}), ...(stage ? { stage } : {}) },
          actor: SYSTEM,
        });
      }
      return;
    }
    if (input.to === 'review') {
      if (doc.status === 'processing') await this.lifecycle.transition(trx, input.documentId, 'review', { stage, actor: SYSTEM });
      return; // already in review (or past it): a replay
    }
    if (input.to === 'processing') {
      if (doc.status === 'processing') {
        if (doc.processing_stage !== stage) await trx.updateTable('document').set({ processing_stage: stage }).where('id', '=', input.documentId).execute();
        return;
      }
      if (doc.status === 'captured' || doc.status === 'failed' || doc.status === 'review') {
        await this.lifecycle.transition(trx, input.documentId, 'processing', { stage, actor: SYSTEM });
      }
      return; // already filed/active: a replay
    }
    if (doc.status === 'review') await this.lifecycle.transition(trx, input.documentId, 'processing', { stage, actor: SYSTEM });
    if (doc.status === 'captured' || doc.status === 'processing' || doc.status === 'review') {
      await this.lifecycle.transition(trx, input.documentId, 'failed', { reason: input.reason ?? null, stage, actor: SYSTEM });
    }
  }

  async applyCapturedMetadata(trx: Tx, input: ApplyCapturedMetadataInput): Promise<void> {
    await applyCapturedMetadata(
      trx,
      { audit: this.audit, outbox: this.outbox },
      {
        documentId: input.documentId,
        templateId: input.templateId,
        userId: input.userId,
        via: input.via,
        actor: input.via === 'review' ? { type: 'user', id: input.userId } : { type: 'system', id: null, onBehalfOf: input.userId },
        values: input.values.map((v) => ({ fieldKey: v.fieldKey, value: v.value as never, confidence: v.confidence, source: v.source === 'import' ? 'extraction' : v.source, bbox: v.bbox })),
      },
    );
  }

  async recordPageCount(trx: Tx, input: RecordPageCountInput): Promise<void> {
    await trx
      .updateTable('document_version')
      .set({ page_count: input.pageCount })
      .where('id', '=', input.versionId)
      .where('document_id', '=', input.documentId)
      .where('page_count', 'is', null)
      .execute();
  }

  private async lockDocument(trx: Tx, documentId: string) {
    const doc = await trx
      .selectFrom('document')
      .select(['status', 'ingest_job_id', 'processing_stage'])
      .where('id', '=', documentId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
    return doc;
  }
}

async function clearStage(trx: Tx, documentId: string): Promise<void> {
  await trx.updateTable('document').set({ processing_stage: null }).where('id', '=', documentId).execute();
}

/** The document name: the requested name, else the file name, trimmed to 255 chars. */
function documentName(name: string, filename: string | null): string {
  const n = (name?.trim() || filename?.trim() || 'Untitled').slice(0, 255);
  return n.length ? n : 'Untitled';
}
