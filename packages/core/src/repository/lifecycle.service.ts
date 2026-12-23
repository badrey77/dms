import { Injectable } from '@nestjs/common';
import { EVENTS, type EventDefinition } from '@dms/contracts/events';
import { findTransition, type DocumentStatus } from '@dms/domain/lifecycle';
import { sql, type Tx } from '@dms/db';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { AppError } from '../platform/errors.js';
import { OutboxService } from '../platform/outbox.service.js';

export interface TransitionOptions {
  /** Pipeline stage shown as `processingStage` while processing. */
  stage?: string | null;
  /** Failure code stored as `failureReason` when moving to `failed`. */
  reason?: string | null;
  actor?: AuditActor;
  details?: Record<string, unknown>;
}

export interface TransitionResult {
  from: DocumentStatus;
  to: DocumentStatus;
  rowVersion: number;
}

const EVENT_DEFS = new Map<string, EventDefinition>(EVENTS.map((d) => [d.type, d as EventDefinition]));

/**
 * The only writer of `document.status` (MASTER_PLAN §3.3). Validates against the domain transition table, then
 * in the caller's transaction updates the row, writes the audit row and the outbox event.
 */
@Injectable()
export class DocumentLifecycleService {
  constructor(
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async transition(trx: Tx, documentId: string, to: DocumentStatus, opts: TransitionOptions = {}): Promise<TransitionResult> {
    const doc = await trx
      .selectFrom('document')
      .select(['status', 'row_version'])
      .where('id', '=', documentId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
    const from = doc.status;
    const rule = findTransition(from, to);
    if (!rule) throw new AppError('INVALID_TRANSITION', `Cannot move a document from ${from} to ${to}`, { from, to });
    const updated = await trx
      .updateTable('document')
      .set({
        status: to,
        previous_status: to === 'trashed' ? from : null,
        processing_stage: to === 'processing' ? (opts.stage ?? null) : null,
        failure_reason: to === 'failed' ? (opts.reason ?? null) : null,
        // First time filed: the start of the `filed` retention trigger (T14.02).
        ...(to === 'filed' ? { filed_at: sql<Date>`coalesce(filed_at, now())` } : {}),
        row_version: sql<number>`row_version + 1`,
      })
      .where('id', '=', documentId)
      .returning('row_version')
      .executeTakeFirstOrThrow();
    const action = rule.event ?? 'document.status_changed';
    await this.audit.record(trx, {
      action,
      resourceType: 'document',
      resourceId: documentId,
      documentId,
      details: { from, to, ...(opts.stage ? { stage: opts.stage } : {}), ...(opts.reason ? { reason: opts.reason } : {}), ...opts.details },
      ...(opts.actor ? { actor: opts.actor } : {}),
    });
    const def = rule.event ? EVENT_DEFS.get(rule.event) : undefined;
    if (def) {
      await this.outbox.emit(trx, def, {
        aggregateId: documentId,
        documentId,
        payload: { documentId, from, to, stage: opts.stage ?? null, reason: opts.reason ?? null, rowVersion: updated.row_version },
        ...(opts.actor ? { actor: { type: opts.actor.type, id: opts.actor.id } } : {}),
      });
    }
    return { from, to, rowVersion: updated.row_version };
  }
}
