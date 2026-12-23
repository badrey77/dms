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
  type DocumentListItem,
  type DocumentListPage,
  type DocumentListQuery,
  type RecentDocument,
  type RecentDocumentsPage,
  type RecentDocumentsQuery,
  type TemplateRef,
} from '@dms/contracts';
import { AclReassigned, DocumentLocked, DocumentMoved, DocumentRenamed, DocumentUnlocked, DocumentVersionCreated } from '@dms/contracts/events';
import { applyDocumentOverlays, decide, type PrincipalSet } from '@dms/domain/acl';
import { IN_CAPTURE, TRASHABLE, canAddVersion, canEditMetadata } from '@dms/domain/lifecycle';
import { Rights, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService, aclFilter } from '../iam/authorization.service.js';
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
import { FolderAccess } from './folder-access.js';
import { displayPath } from './folder-paths.js';
import { DocumentLifecycleService } from './lifecycle.service.js';
import { activeHoldsOf, documentActions, holdsOfDocuments } from './record-guards.js';
import { VERSION_CONTENT_PORT, type VersionContentPort } from './version-content.port.js';

/** Check-out lock lifetime (D-22): 7 days, then the lock is ignored and replaced by the next checkout. */
export const LOCK_TTL_MS = 7 * 24 * 3600_000;

/** Lifecycle bookkeeping and request-level rows that the Activity tab does not show (still in the audit log). */
export const ACTIVITY_HIDDEN_ACTIONS = ['document.processing_started', 'document.filed', 'document.activated', 'document.checkin_started'] as const;

/** Detail keys exposed by `GET /documents/{id}/activity` (READ_META holders, D-27: filtered fields). */
const ACTIVITY_DETAIL_KEYS = ['name', 'oldName', 'comment', 'from', 'to', 'stage', 'reason', 'page', 'size', 'disposition', 'released', 'forced', 'filename', 'fields', 'template'];
/** Link rows name the other document, which the reader may not be allowed to see: only the link type is shown. */
const LINK_ACTIONS: readonly string[] = ['document.link_added', 'document.link_removed'];

export interface DocumentResult {
  document: Document;
  etag: number;
}

export type CheckinOutcome = { kind: 'accepted'; ingestJobId: string; location: string } | { kind: 'released'; result: DocumentResult };

const VersionCursor = z.object({ n: z.number().int() });
const ActivityCursor = z.object({ t: z.string(), id: z.uuid() });
const TrashCursor = z.object({ t: z.string(), id: z.uuid() });
const NameCursor = z.object({ n: z.string(), id: z.uuid() });
const RecentCursor = z.object({ t: z.string(), id: z.uuid() });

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
    private readonly folders: FolderAccess,
    private readonly lifecycle: DocumentLifecycleService,
    private readonly authz: AuthorizationService,
    @Inject(VERSION_CONTENT_PORT) private readonly versionContent: VersionContentPort,
    @Optional() @Inject(INGEST_SUBMISSION_PORT) private readonly ingest?: IngestSubmissionPort,
  ) {}

  async get(id: string): Promise<DocumentResult> {
    return this.db.read(async (trx) => this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META)));
  }

  /** `PATCH /documents/{id}` (T1.07): rename with If-Match (428 / 412), EDIT_META. */
  async rename(id: string, ifMatch: string | undefined, input: { name: string }): Promise<DocumentResult> {
    const name = input.name.trim();
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true, guard: 'metadata' });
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
   * `POST /documents/{id}/versions/{n}/restore` (T3.01): version n+1 pointing at the blob of version n, in one
   * transaction (history is never altered). EDIT_CONTENT; If-Match; 409 DOCUMENT_LOCKED when someone else holds the
   * checkout (the caller's own checkout is kept). Page and rendition rows are copied (same blob, same pages).
   */
  async restoreVersion(id: string, n: number, ifMatch: string | undefined, input: { comment?: string | undefined }): Promise<DocumentResult & { versionNo: number }> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, version: n, guard: 'content' });
      if (a.lock && a.lock.lockedBy !== me) throw await this.lockedError(trx, a.lock);
      await this.assertRights(a, Rights.EDIT_CONTENT);
      checkIfMatch(ifMatch, a.document.rowVersion, 'document');
      if (!canAddVersion(a.document.status) || a.document.isRecord) {
        throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot get a new version`);
      }
      const from = a.version!;
      const max = await trx
        .selectFrom('document_version')
        .select((eb) => eb.fn.max<number>('version_no').as('n'))
        .where('document_id', '=', id)
        .executeTakeFirst();
      const versionNo = (max?.n ?? 0) + 1;
      const versionId = newId();
      const comment = input.comment?.trim() || `Restored from v${from.versionNo}`;
      await trx
        .insertInto('document_version')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id: versionId,
          document_id: id,
          version_no: versionNo,
          original_blob_sha256: from.originalBlobSha256,
          mime: from.mime,
          size_bytes: from.sizeBytes,
          original_filename: from.originalFilename,
          page_count: from.pageCount,
          comment,
          source: 'restore',
          restored_from_version_no: from.versionNo,
          created_by: me,
        })
        .execute();
      await this.versionContent.copyDerived(trx, { fromVersionId: from.id, toVersionId: versionId });
      const upd = await trx
        .updateTable('document')
        .set({ current_version_id: versionId, row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .returning('row_version')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        action: 'document.version_restored',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        versionNo,
        details: { from: from.versionNo, comment },
      });
      await this.outbox.emit(trx, DocumentVersionCreated, {
        aggregateId: id,
        documentId: id,
        payload: { documentId: id, versionId, versionNo, source: 'restore', ingestJobId: null, rowVersion: upd.row_version, restoredFromVersionNo: from.versionNo },
      });
      const result = await this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META));
      return { ...result, versionNo };
    });
  }

  /**
   * `POST /documents/{id}/checkout` (T1.09). 409 DOCUMENT_LOCKED (with the holder) when someone else holds it;
   * idempotent for the holder. Two parallel checkouts: the document row lock serializes them, one wins.
   */
  async checkout(id: string): Promise<{ lock: DocumentLock; etag: number }> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, version: 'none', guard: 'content' });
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
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, guard: 'content' });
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
          details: pickDetails(r.details, r.action),
        })),
        nextCursor: rows.length > page.limit && last ? encodeCursor({ t: last.occurred_at.toISOString(), id: last.id }) : null,
      };
    });
  }

  /** `POST /documents/{id}/move` (T2.06): EDIT_META on the document, CREATE on the target folder. */
  async move(id: string, ifMatch: string | undefined, targetFolderId: string): Promise<DocumentResult> {
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true, guard: 'metadata' });
      checkIfMatch(ifMatch, a.document.rowVersion, 'document');
      if (a.document.status === 'trashed' || IN_CAPTURE.includes(a.document.status)) {
        throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot be moved`);
      }
      const { folder: target } = await this.folders.load(trx, targetFolderId, Rights.CREATE);
      if (target.id === a.document.folderId) return this.toResult(trx, a);
      const follow = a.document.aclInherited && a.document.aclId !== target.acl_id;
      const row = await trx
        .updateTable('document')
        .set({ folder_id: target.id, ...(follow ? { acl_id: target.acl_id } : {}), row_version: sql<number>`row_version + 1` })
        .where('id', '=', id)
        .returning('row_version')
        .executeTakeFirstOrThrow();
      if (follow) {
        await this.outbox.emit(trx, AclReassigned, {
          aggregateId: target.acl_id,
          payload: { resourceType: 'document', resourceId: id, fromAclId: a.document.aclId, toAclId: target.acl_id, reason: 'move', folders: 0, documents: 1 },
        });
      }
      const from = a.document.folderId;
      await this.audit.record(trx, { action: 'document.moved', resourceType: 'document', resourceId: id, documentId: id, details: { name: a.document.name, from, to: target.id, toName: target.name } });
      await this.outbox.emit(trx, DocumentMoved, { aggregateId: id, documentId: id, payload: { documentId: id, fromFolderId: from, toFolderId: target.id, rowVersion: row.row_version } });
      return this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META));
    });
  }

  /**
   * `DELETE /documents/{id}` (T2.06, CONC §3 guards): DELETE right, not a record, no legal hold, not checked out by
   * someone else, status trashable. The caller's own lock is released. Returns the trashed document.
   */
  async trash(id: string, ifMatch: string | undefined): Promise<DocumentResult> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true, ignoreLock: true, version: 'none', guard: 'delete' });
      checkIfMatch(ifMatch, a.document.rowVersion, 'document');
      if (a.document.status === 'trashed') return this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META));
      if (a.lock && a.lock.lockedBy !== me) throw await this.lockedError(trx, a.lock);
      await this.assertRights(a, Rights.DELETE);
      if (!TRASHABLE.includes(a.document.status)) {
        throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot be deleted`, { from: a.document.status, to: 'trashed' });
      }
      if (a.lock) await trx.deleteFrom('document_lock').where('document_id', '=', id).execute();
      await this.lifecycle.transition(trx, id, 'trashed', { details: { name: a.document.name } });
      await trx.updateTable('document').set({ trashed_at: sql<Date>`now()`, trashed_by: me }).where('id', '=', id).execute();
      return this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META));
    });
  }

  /** `POST /documents/{id}/restore` (T2.06): DELETE right; back to the status it had; its folder must be live. */
  async restore(id: string): Promise<DocumentResult> {
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { forUpdate: true });
      if (a.document.status !== 'trashed') return this.toResult(trx, a);
      await this.assertRights(a, Rights.DELETE);
      const extra = await trx
        .selectFrom('document as d')
        .innerJoin('folder as f', 'f.id', 'd.folder_id')
        .select(['d.previous_status', 'f.deleted_at'])
        .where('d.id', '=', id)
        .executeTakeFirstOrThrow();
      if (extra.deleted_at) throw new AppError('CONFLICT', 'Its folder is in the trash: restore the folder first');
      const to = extra.previous_status && TRASHABLE.includes(extra.previous_status) ? extra.previous_status : 'active';
      await this.lifecycle.transition(trx, id, to, { details: { name: a.document.name } });
      await trx.updateTable('document').set({ trashed_at: null, trashed_by: null }).where('id', '=', id).execute();
      return this.toResult(trx, await this.access.loadIn(trx, id, Rights.READ_META));
    });
  }

  /** `POST /documents/{id}/break-glass` (D-16): `acl.break_glass` holders read one document for a while, with a reason. */
  async breakGlass(id: string, input: { reason: string; minutes: number }): Promise<{ documentId: string; expiresAt: string; reason: string }> {
    const principal = await this.authz.requirePermission('acl.break_glass', { type: 'document', id });
    return this.db.tx(async (trx) => {
      const doc = await trx.selectFrom('document').select('id').where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
      if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
      const expiresAt = new Date(Date.now() + input.minutes * 60_000);
      await trx
        .insertInto('break_glass_grant')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), user_id: principal.userId, document_id: id, reason: input.reason, expires_at: expiresAt })
        .execute();
      await this.audit.record(trx, {
        action: 'document.break_glass',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: { severity: 'high', reason: input.reason, minutes: input.minutes, expiresAt: expiresAt.toISOString() },
      });
      return { documentId: id, expiresAt: expiresAt.toISOString(), reason: input.reason };
    });
  }

  /**
   * `GET /documents` (T2.06): ACL-filtered documents with D-16 list fields. `trashedBy` (me or a user id, the latter
   * needs `admin.users`) lists the trash, newest first; otherwise by name. `checkedOutBy=me`, `folderId`, `status`.
   */
  async list(q: DocumentListQuery): Promise<DocumentListPage> {
    const principal = this.ctx.requirePrincipal();
    let trashedBy: string | null = null;
    if (q.trashedBy) {
      trashedBy = q.trashedBy === 'me' ? principal.userId : q.trashedBy;
      if (trashedBy !== principal.userId) await this.authz.requirePermission('admin.users', { type: 'document' });
    }
    const status = trashedBy ? 'trashed' : (q.status ?? null);
    const trash = status === 'trashed';
    return this.db.read(async (trx) => {
      const ps = this.authz.principalSetOf(principal);
      const readable = await this.authz.readableAclIds(trx, ps);
      const seesCapture = this.authz.hasPermission(principal, 'capture.review');
      let query = listQuery(trx, principal.userId, readable, seesCapture).limit(q.limit + 1);
      query = status ? query.where('d.status', '=', status) : query.where('d.status', '<>', 'trashed');
      if (!trash) query = query.where('f.deleted_at', 'is', null);
      if (trashedBy) query = query.where('d.trashed_by', '=', trashedBy);
      if (q.checkedOutBy === 'me') {
        // Two steps on purpose: the caller's locks first (document_lock_holder_idx, a few rows), then those
        // documents by primary key. Under forced RLS the planner has no usable statistics and otherwise scans every
        // document (T3.04: 3 s at 100k documents).
        const locked = await trx
          .selectFrom('document_lock')
          .select('document_id')
          .where('locked_by', '=', principal.userId)
          .where('expires_at', '>', sql<Date>`now()`)
          .execute();
        if (!locked.length) return { items: [], nextCursor: null };
        query = query.where(sql<SqlBool>`d.id = any(${sql.val(locked.map((l) => l.document_id))}::uuid[])`);
      }
      if (q.folderId) query = query.where('d.folder_id', '=', q.folderId);
      if (q.q) query = query.where(sql<SqlBool>`strpos(lower(d.name), lower(${q.q})) > 0`);
      if (trash) {
        query = query.orderBy('d.trashed_at', 'desc').orderBy('d.id', 'desc');
        if (q.cursor) {
          const c = decodeCursor(q.cursor, TrashCursor);
          if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
          query = query.where((eb) => eb(eb.tuple(eb.ref('d.trashed_at'), eb.ref('d.id')), '<', eb.tuple(eb.val(new Date(c.t)), eb.val(c.id))));
        }
      } else {
        query = query.orderBy((eb) => eb.fn('lower', [eb.ref('d.name')])).orderBy('d.id');
        if (q.cursor) {
          const c = decodeCursor(q.cursor, NameCursor);
          if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
          query = query.where((eb) => eb(eb.tuple(eb.fn<string>('lower', [eb.ref('d.name')]), eb.ref('d.id')), '>', eb.tuple(c.n, c.id)));
        }
      }
      const rows = await query.execute();
      const pageRows = rows.slice(0, q.limit);
      const items = await this.toListItems(trx, pageRows, ps, principal.userId, seesCapture);
      const last = pageRows.at(-1);
      let nextCursor: string | null = null;
      if (rows.length > q.limit && last) nextCursor = trash ? encodeCursor({ t: last.trashed_at!.toISOString(), id: last.id }) : encodeCursor({ n: last.sort_key, id: last.id });
      return { items, nextCursor };
    });
  }

  /**
   * `GET /me/recent-documents` (T3.02): the documents the caller viewed last, newest first, filtered by the
   * caller's current rights (same visibility as `GET /documents`; trashed documents are left out).
   */
  async recent(q: RecentDocumentsQuery): Promise<RecentDocumentsPage> {
    const principal = this.ctx.requirePrincipal();
    return this.db.read(async (trx) => {
      const ps = this.authz.principalSetOf(principal);
      const readable = await this.authz.readableAclIds(trx, ps);
      const seesCapture = this.authz.hasPermission(principal, 'capture.review');
      let query = listQuery(trx, principal.userId, readable, seesCapture)
        .innerJoin('recent_document as r', (j) => j.onRef('r.document_id', '=', 'd.id').on('r.user_id', '=', principal.userId))
        .select(['r.id as recent_id', 'r.viewed_at', 'r.last_version_no'])
        .where('d.status', '<>', 'trashed')
        .where('f.deleted_at', 'is', null)
        .orderBy('r.viewed_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(q.limit + 1);
      if (q.cursor) {
        const c = decodeCursor(q.cursor, RecentCursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        query = query.where((eb) => eb(eb.tuple(eb.ref('r.viewed_at'), eb.ref('r.id')), '<', eb.tuple(eb.val(new Date(c.t)), eb.val(c.id))));
      }
      const rows = await query.execute();
      const pageRows = rows.slice(0, q.limit);
      const items = await this.toListItems(trx, pageRows, ps, principal.userId, seesCapture);
      const last = pageRows.at(-1);
      return {
        items: items.map((item, i): RecentDocument => {
          const r = pageRows[i]!;
          return { ...item, lastViewedAt: r.viewed_at.toISOString(), lastVersionNo: r.last_version_no };
        }),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.viewed_at.toISOString(), id: last.recent_id }) : null,
      };
    });
  }

  /**
   * D-16 list rows for the given ids, with the same visibility as `GET /documents` (search results, T5.04). Ids the
   * caller cannot see are simply absent from the map.
   */
  /** Creation time and creator of documents (search hits; the ids were already filtered by the caller's rights). */
  async creationInfo(trx: Tx, ids: readonly string[]): Promise<{ id: string; created_at: Date; created_by: string | null }[]> {
    if (!ids.length) return [];
    return trx.selectFrom('document').select(['id', 'created_at', 'created_by']).where(sql<SqlBool>`id = any(${sql.val([...ids])}::uuid[])`).execute();
  }

  async listItemsByIds(trx: Tx, ids: readonly string[], ps: PrincipalSet, userId: string, readable: readonly string[], seesCapture: boolean): Promise<Map<string, DocumentListItem>> {
    if (!ids.length) return new Map();
    const rows = await listQuery(trx, userId, readable, seesCapture)
      .where(sql<SqlBool>`d.id = any(${sql.val([...ids])}::uuid[])`)
      .where('d.status', '<>', 'trashed')
      .where('f.deleted_at', 'is', null)
      .execute();
    const items = await this.toListItems(trx, rows, ps, userId, seesCapture);
    return new Map(items.map((i) => [i.id, i]));
  }

  // ---- helpers ----

  /** D-16 list rows (rights after overlays, lock holder, folder display path) for rows of {@link listQuery}. */
  private async toListItems(trx: Tx, pageRows: ListRow[], ps: PrincipalSet, userId: string, seesCapture: boolean): Promise<DocumentListItem[]> {
    const masks = await this.authz.masksForAcls(trx, pageRows.map((r) => r.acl_id), ps);
    const users = await this.users.summaries(trx, pageRows.flatMap((r) => [r.locked_by, r.trashed_by]));
    const paths = await folderDisplayPaths(trx, pageRows.map((r) => r.folder_path));
    const holds = await holdsOfDocuments(trx, pageRows.filter((r) => r.legal_hold).map((r) => r.id));
    return pageRows.map((r) => ({
      kind: 'document',
      id: r.id,
      name: r.name,
      updatedAt: r.updated_at.toISOString(),
      rights: toWireNames(
        applyDocumentOverlays(masks.get(r.acl_id) ?? 0, { status: r.status, createdBy: r.created_by, legalHold: r.legal_hold, lockedBy: r.locked_by, userId, seesCapture }),
      ),
      status: r.status,
      processingStage: r.processing_stage,
      failureReason: r.failure_reason,
      lock: r.locked_by && r.locked_at && r.expires_at ? { lockedBy: users.get(r.locked_by)!, lockedAt: r.locked_at.toISOString(), expiresAt: r.expires_at.toISOString() } : null,
      legalHold: r.legal_hold,
      holds: holds.get(r.id) ?? [],
      isRecord: r.is_record,
      actions: documentActions(r.is_record, holds.get(r.id) ?? [], r.status),
      currentVersionNo: r.version_no,
      mime: r.mime,
      pageCount: r.page_count,
      sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
      folderId: r.folder_id,
      folderPath: paths.get(r.folder_path) ?? '/',
      trashedAt: r.trashed_at?.toISOString() ?? null,
      trashedBy: r.trashed_by ? (users.get(r.trashed_by) ?? null) : null,
    }));
  }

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
    const holds = await activeHoldsOf(trx, d.id, d.folderId);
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
        legalHold: d.legalHold || holds.length > 0,
        holds,
        isRecord: d.isRecord,
        actions: documentActions(d.isRecord, holds, d.status),
        rights: a.rights,
        template: await templateRef(trx, d.templateId),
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

/** `{id, key, name, status}` of a template (Document.template, DocumentMetadata.template). */
export async function templateRef(trx: Tx, templateId: string | null): Promise<TemplateRef | null> {
  if (!templateId) return null;
  const t = await trx.selectFrom('template').select(['id', 'key', 'name', 'status']).where('id', '=', templateId).executeTakeFirst();
  return t ? { id: t.id, key: t.key, name: t.name, status: t.status as TemplateRef['status'] } : null;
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
    restoredFrom: v.restoredFrom,
    createdAt: v.createdAt.toISOString(),
    createdBy: userOrUnknown(users, v.createdBy),
  };
}

function toLockDto(l: LockRecord, users: Map<string, UserSummary>): DocumentLock {
  return { lockedBy: userOrUnknown(users, l.lockedBy), lockedAt: l.lockedAt.toISOString(), expiresAt: l.expiresAt.toISOString() };
}

/** Display paths (`/Acme Corp/Finance`) for folder ltree paths, with one query for all their labels. */
export async function folderDisplayPaths(trx: Tx, paths: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(paths)];
  const labels = [...new Set(unique.flatMap((p) => p.split('.')))];
  const out = new Map<string, string>();
  if (!labels.length) return out;
  const ids = labels.map((l) => `${l.slice(0, 8)}-${l.slice(8, 12)}-${l.slice(12, 16)}-${l.slice(16, 20)}-${l.slice(20)}`);
  const rows = await trx.selectFrom('folder').select(['id', 'name']).where('id', 'in', ids).execute();
  const names = new Map(rows.map((r) => [r.id.replaceAll('-', ''), r.name]));
  for (const p of unique) out.set(p, displayPath(p.split('.').map((l) => names.get(l) ?? '?')));
  return out;
}

function pickDetails(raw: unknown, action?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out;
  if (action && LINK_ACTIONS.includes(action)) return 'type' in raw ? { type: (raw as Record<string, unknown>).type } : out;
  for (const k of ACTIVITY_DETAIL_KEYS) if (k in raw) out[k] = (raw as Record<string, unknown>)[k];
  return out;
}

/**
 * Documents the user may see in lists (READ_META through the ACL; in-capture documents only for reviewers and
 * their uploader), with the D-16 list columns. `GET /documents` and `GET /me/recent-documents` add their filters.
 */
function listQuery(trx: Tx, userId: string, readable: readonly string[], seesCapture: boolean) {
  return trx
    .selectFrom('document as d')
    .innerJoin('folder as f', 'f.id', 'd.folder_id')
    .leftJoin('document_version as v', (j) => j.onRef('v.id', '=', 'd.current_version_id'))
    .leftJoin('document_lock as l', (j) => j.onRef('l.document_id', '=', 'd.id').on('l.expires_at', '>', sql<Date>`now()`))
    .select((eb) => [
      'd.id',
      'd.name',
      'd.folder_id',
      'd.updated_at',
      'd.acl_id',
      'd.status',
      'd.processing_stage',
      'd.failure_reason',
      'd.legal_hold',
      'd.is_record',
      'd.created_by',
      'd.trashed_at',
      'd.trashed_by',
      'f.path as folder_path',
      'v.version_no',
      'v.mime',
      'v.page_count',
      'v.size_bytes',
      'l.locked_by',
      'l.locked_at',
      'l.expires_at',
      eb.fn<string>('lower', [eb.ref('d.name')]).as('sort_key'),
    ])
    .where('d.deleted_at', 'is', null)
    .where(aclFilter('d.acl_id', readable))
    .where(sql<SqlBool>`(${seesCapture} or d.status <> all(${sql.val([...IN_CAPTURE])}::doc_status[]) or d.created_by = ${userId}::uuid)`);
}

type ListRow = Awaited<ReturnType<ReturnType<typeof listQuery>['execute']>>[number];
