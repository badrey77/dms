import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  newId,
  type ActivityEntry,
  type CursorPage,
  type Document,
  type DocumentLock,
  type DocumentVersion,
  type PageQuery,
  type UserSummary,
} from '@dms/contracts';
import { DocumentLocked, DocumentRenamed, DocumentUnlocked } from '@dms/contracts/events';
import { decide } from '@dms/domain/acl';
import { canAddVersion, canEditMetadata } from '@dms/domain/lifecycle';
import { Rights, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import {
  DocumentAccessService,
  selectLock,
  toVersionRecord,
  versionQuery,
  type DocumentAccess,
  type LockRecord,
  type VersionRecord,
} from './document-access.service.js';
import { INGEST_SUBMISSION_PORT, type IngestSubmissionPort } from './ingest-submission.port.js';

/** Check-out lock lifetime (D-22): 7 days, then the lock is ignored and replaced by the next checkout. */
export const LOCK_TTL_MS = 7 * 24 * 3600_000;

/** Lifecycle bookkeeping and request-level rows that the Activity tab does not show (still in the audit log). */
export const ACTIVITY_HIDDEN_ACTIONS = ['document.processing_started', 'document.filed', 'document.activated', 'document.checkin_started'] as const;

/** Detail keys exposed by `GET /documents/{id}/activity` (READ_META holders, D-27: filtered fields). */
const ACTIVITY_DETAIL_KEYS = ['name', 'oldName', 'comment', 'from', 'to', 'stage', 'reason', 'page', 'size', 'disposition', 'released', 'forced', 'filename'];

export interface DocumentResult {
  document: Document;
  etag: number;
}

export type CheckinOutcome = { kind: 'accepted'; ingestJobId: string; location: string } | { kind: 'released'; result: DocumentResult };

const VersionCursor = z.object({ n: z.number().int() });
const ActivityCursor = z.object({ t: z.string(), id: z.uuid() });

/** Documents: read API (T1.07), rename, versions and checkout / check-in (T1.09), activity (T1.03). */
@Injectable()
export class DocumentsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: DocumentAccessService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    @Optional() @Inject(INGEST_SUBMISSION_PORT) private readonly ingest?: IngestSubmissionPort,
  ) {}

  async get(id: string): Promise<DocumentResult> {
    return this.db.read(async (trx) => this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META)));
  }

  /** `PATCH /documents/{id}` (T1.07): rename with If-Match (428 / 412), EDIT_META. */
  async rename(id: string, ifMatch: string | undefined, input: { name: string }): Promise<DocumentResult> {
    const name = input.name.trim();
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true });
      checkIfMatch(ifMatch, a.document.rowVersion, 'document');
      if (!canEditMetadata(a.document.status)) {
        throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot be renamed`);
      }
      if (name === a.document.name) return this.toResult(trx, a);
      const row = await trx
        .updateTable('document')
        .set({ name, row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .returning('row_version')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'document.renamed', resourceType: 'document', resourceId: id, documentId: id, details: { name, oldName: a.document.name } });
      await this.outbox.emit(trx, DocumentRenamed, { aggregateId: id, documentId: id, payload: { documentId: id, name, oldName: a.document.name, rowVersion: row.row_version } });
      return this.toResult(trx, { ...a, document: { ...a.document, name, rowVersion: row.row_version, updatedAt: new Date() } });
    });
  }

  /** Versions, newest first. */
  async versions(id: string, page: PageQuery): Promise<CursorPage<DocumentVersion>> {
    return this.db.read(async (trx) => {
      await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      let after: z.infer<typeof VersionCursor> | null = null;
      if (page.cursor) {
        after = decodeCursor(page.cursor, VersionCursor);
        if (!after) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
      }
      let q = versionQuery(trx).where('document_id', '=', id).orderBy('version_no', 'desc').limit(page.limit + 1);
      if (after) q = q.where('version_no', '<', after.n);
      const rows = (await q.execute()).map(toVersionRecord);
      const pageRows = rows.slice(0, page.limit);
      const users = await this.users.summaries(trx, pageRows.map((v) => v.createdBy));
      const last = pageRows.at(-1);
      return {
        items: pageRows.map((v) => toVersionDto(v, users)),
        nextCursor: rows.length > page.limit && last ? encodeCursor({ n: last.versionNo }) : null,
      };
    });
  }

  async version(id: string, n: number): Promise<DocumentVersion> {
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { version: n });
      const v = a.version!;
      return toVersionDto(v, await this.users.summaries(trx, [v.createdBy]));
    });
  }

  /**
   * `POST /documents/{id}/checkout` (T1.09). 409 DOCUMENT_LOCKED (with the holder) when someone else holds it;
   * idempotent for the holder. Two parallel checkouts: the document row lock serializes them, one wins.
   */
  async checkout(id: string): Promise<{ lock: DocumentLock; etag: number }> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, version: 'none' });
      if (a.lock && a.lock.lockedBy !== me) throw await this.lockedError(trx, a.lock);
      await this.assertRights(a, Rights.EDIT_CONTENT);
      if (a.lock) return { lock: await this.lockDto(trx, a.lock), etag: a.document.rowVersion };
      if (!canAddVersion(a.document.status)) {
        throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot be checked out`);
      }
      await trx.deleteFrom('document_lock').where('document_id', '=', id).where('expires_at', '<=', sql<Date>`now()`).execute();
      const inserted = await trx
        .insertInto('document_lock')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), document_id: id, locked_by: me, expires_at: new Date(Date.now() + LOCK_TTL_MS) })
        .onConflict((oc) => oc.columns(['tenant_id', 'document_id']).doNothing())
        .returning(['locked_by', 'locked_at', 'expires_at'])
        .executeTakeFirst();
      if (!inserted) {
        const holder = await selectLock(trx, id);
        if (holder) throw await this.lockedError(trx, holder);
        throw new AppError('CONFLICT', 'The document lock changed; retry');
      }
      const lock: LockRecord = { lockedBy: inserted.locked_by, lockedAt: inserted.locked_at, expiresAt: inserted.expires_at };
      const etag = await bumpRowVersion(trx, id);
      await this.audit.record(trx, { action: 'document.checked_out', resourceType: 'document', resourceId: id, documentId: id, details: { expiresAt: lock.expiresAt.toISOString() } });
      await this.outbox.emit(trx, DocumentLocked, { aggregateId: id, documentId: id, payload: { documentId: id, lockedBy: me, expiresAt: lock.expiresAt.toISOString() } });
      return { lock: await this.lockDto(trx, lock), etag };
    });
  }

  /**
   * `DELETE /documents/{id}/checkout` (T1.09): the holder cancels; anyone else needs `force=true` and MANAGE_ACL
   * (audited as `document.lock_forced`). No lock → no-op.
   */
  async cancelCheckout(id: string, force: boolean): Promise<void> {
    const me = this.ctx.requirePrincipal().userId;
    await this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, version: 'none' });
      if (!a.lock) return;
      const mine = a.lock.lockedBy === me;
      if (!mine && !force) throw await this.lockedError(trx, a.lock);
      if (!mine) await this.assertRights(a, Rights.MANAGE_ACL);
      await trx.deleteFrom('document_lock').where('document_id', '=', id).execute();
      await bumpRowVersion(trx, id);
      await this.audit.record(trx, {
        action: mine ? 'document.checkout_cancelled' : 'document.lock_forced',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: mine ? {} : { forced: true, previousHolder: a.lock.lockedBy },
      });
      await this.outbox.emit(trx, DocumentUnlocked, {
        aggregateId: id,
        documentId: id,
        payload: { documentId: id, previousHolder: a.lock.lockedBy, reason: mine ? 'cancelled' : 'forced' },
      });
    });
  }

  /**
   * `POST /documents/{id}/checkin` (T1.09, D-03). The caller must hold the lock and send If-Match.
   * With `uploadId`: a `new_version` ingest job (PIPE, through {@link IngestSubmissionPort}); the lock is kept
   * until `register` creates version n+1. Without: the lock is released (200).
   */
  async checkin(id: string, ifMatch: string | undefined, input: { uploadId?: string | undefined; comment?: string | undefined }, idempotencyKey: string | null): Promise<CheckinOutcome> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true });
      if (a.lock && a.lock.lockedBy !== me) throw await this.lockedError(trx, a.lock);
      await this.assertRights(a, Rights.EDIT_CONTENT);
      checkIfMatch(ifMatch, a.document.rowVersion, 'document');
      if (!a.lock) throw new AppError('CONFLICT', 'Check the document out before checking it in');
      const comment = input.comment?.trim() || null;
      if (input.uploadId) {
        if (!canAddVersion(a.document.status)) {
          throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot get a new version`);
        }
        if (!this.ingest) throw new AppError('NOT_IMPLEMENTED', 'Check-in with a file needs the ingest pipeline (PIPE binds IngestSubmissionPort)');
        const { ingestJobId } = await this.ingest.submitCheckin(trx, { documentId: id, uploadId: input.uploadId, comment, submittedBy: me, idempotencyKey });
        await this.audit.record(trx, {
          action: 'document.checkin_started',
          resourceType: 'document',
          resourceId: id,
          documentId: id,
          details: { ingestJobId, uploadId: input.uploadId, ...(comment ? { comment } : {}) },
        });
        return { kind: 'accepted', ingestJobId, location: `/api/v1/ingest/${ingestJobId}` };
      }
      await trx.deleteFrom('document_lock').where('document_id', '=', id).execute();
      const rowVersion = await bumpRowVersion(trx, id);
      await this.audit.record(trx, {
        action: 'document.checked_in',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        versionNo: a.version?.versionNo ?? null,
        details: { released: true, ...(comment ? { comment } : {}) },
      });
      await this.outbox.emit(trx, DocumentUnlocked, { aggregateId: id, documentId: id, payload: { documentId: id, previousHolder: me, reason: 'checked_in' } });
      return { kind: 'released', result: await this.toResult(trx, { ...a, lock: null, document: { ...a.document, rowVersion, updatedAt: new Date() } }) };
    });
  }

  /** `GET /documents/{id}/activity` (T1.03, D-27): the document's audit trail for READ_META holders, newest first. */
  async activity(id: string, page: PageQuery): Promise<CursorPage<ActivityEntry>> {
    return this.db.read(async (trx) => {
      await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      let after: z.infer<typeof ActivityCursor> | null = null;
      if (page.cursor) {
        after = decodeCursor(page.cursor, ActivityCursor);
        if (!after) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
      }
      let q = trx
        .selectFrom('audit_event')
        .select(['id', 'occurred_at', 'action', 'actor_type', 'actor_id', 'version_no', 'details'])
        .where('document_id', '=', id)
        .where('outcome', '=', 'success')
        .where('action', 'not in', [...ACTIVITY_HIDDEN_ACTIONS])
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .limit(page.limit + 1);
      if (after) {
        const a = after;
        q = q.where((eb) => eb(eb.tuple(eb.ref('occurred_at'), eb.ref('id')), '<', eb.tuple(eb.val(new Date(a.t)), eb.val(a.id))));
      }
      const rows = await q.execute();
      const pageRows = rows.slice(0, page.limit);
      const users = await this.users.summaries(trx, pageRows.filter((r) => r.actor_type === 'user').map((r) => r.actor_id));
      const last = pageRows.at(-1);
      return {
        items: pageRows.map((r) => ({
          id: r.id,
          occurredAt: r.occurred_at.toISOString(),
          action: r.action,
          actor: r.actor_type === 'user' && r.actor_id ? (users.get(r.actor_id) ?? null) : null,
          versionNo: r.version_no,
          details: pickDetails(r.details),
        })),
        nextCursor: rows.length > page.limit && last ? encodeCursor({ t: last.occurred_at.toISOString(), id: last.id }) : null,
      };
    });
  }

  // ---- helpers ----

  private async assertRights(a: DocumentAccess, required: number): Promise<void> {
    if (decide(a.mask, required) === 'allow') return;
    await this.audit.recordDenied({
      action: 'document.access_denied',
      resourceType: 'document',
      resourceId: a.document.id,
      documentId: a.document.id,
      details: { required: toWireNames(required), held: a.rights },
    });
    throw new AppError('ACL_DENIED', 'You do not have the rights needed on this document');
  }

  private async lockedError(trx: Tx, lock: LockRecord): Promise<AppError> {
    const dto = await this.lockDto(trx, lock);
    return new AppError('DOCUMENT_LOCKED', `Checked out by ${dto.lockedBy.displayName}`, { lock: dto });
  }

  private async lockDto(trx: Tx, lock: LockRecord): Promise<DocumentLock> {
    const users = await this.users.summaries(trx, [lock.lockedBy]);
    return toLockDto(lock, users);
  }

  /** Full Document DTO for an access result (rights after overlays). */
  async toResult(trx: Tx, a: DocumentAccess): Promise<DocumentResult> {
    const users = await this.users.summaries(trx, [a.document.createdBy, a.version?.createdBy, a.lock?.lockedBy]);
    const d = a.document;
    return {
      etag: d.rowVersion,
      document: {
        id: d.id,
        folderId: d.folderId,
        name: d.name,
        status: d.status,
        processingStage: d.processingStage,
        failureReason: d.failureReason,
        currentVersion: a.version && a.version.id === d.currentVersionId ? toVersionDto(a.version, users) : await this.currentVersionDto(trx, d.id, d.currentVersionId),
        lock: a.lock ? toLockDto(a.lock, users) : null,
        legalHold: d.legalHold,
        rights: a.rights,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
        createdBy: userOrUnknown(users, d.createdBy),
        rowVersion: d.rowVersion,
      },
    };
  }

  private async currentVersionDto(trx: Tx, documentId: string, versionId: string | null): Promise<DocumentVersion | null> {
    if (!versionId) return null;
    const r = await versionQuery(trx).where('document_id', '=', documentId).where('id', '=', versionId).executeTakeFirst();
    if (!r) return null;
    const v = toVersionRecord(r);
    return toVersionDto(v, await this.users.summaries(trx, [v.createdBy]));
  }
}

export function checkIfMatch(ifMatch: string | undefined, rowVersion: number, what: string): void {
  const ok = ifMatchSatisfied(ifMatch, rowVersion);
  if (ok === 'missing') throw new AppError('PRECONDITION_REQUIRED', `Send If-Match with the ${what} ETag`);
  if (!ok) throw new AppError('VERSION_CONFLICT', `The ${what} changed since you loaded it`, { currentRowVersion: rowVersion });
}

async function bumpRowVersion(trx: Tx, id: string): Promise<number> {
  const r = await trx.updateTable('document').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', id).returning('row_version').executeTakeFirstOrThrow();
  return r.row_version;
}

const UNKNOWN: UserSummary = { id: '00000000-0000-0000-0000-000000000000', displayName: 'System', email: null };

function userOrUnknown(users: Map<string, UserSummary>, id: string | null | undefined): UserSummary {
  return (id && users.get(id)) || UNKNOWN;
}

export function toVersionDto(v: VersionRecord, users: Map<string, UserSummary>): DocumentVersion {
  return {
    id: v.id,
    versionNo: v.versionNo,
    label: v.label,
    mime: v.mime,
    originalFilename: v.originalFilename,
    pageCount: v.pageCount,
    sizeBytes: v.sizeBytes,
    comment: v.comment,
    source: v.source,
    createdAt: v.createdAt.toISOString(),
    createdBy: userOrUnknown(users, v.createdBy),
  };
}

function toLockDto(l: LockRecord, users: Map<string, UserSummary>): DocumentLock {
  return { lockedBy: userOrUnknown(users, l.lockedBy), lockedAt: l.lockedAt.toISOString(), expiresAt: l.expiresAt.toISOString() };
}

function pickDetails(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ACTIVITY_DETAIL_KEYS) if (k in raw) out[k] = (raw as Record<string, unknown>)[k];
  return out;
}
