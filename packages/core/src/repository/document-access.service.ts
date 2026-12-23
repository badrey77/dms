import { Injectable } from '@nestjs/common';
import { applyDocumentOverlays, decide, withBreakGlass } from '@dms/domain/acl';
import type { DocumentStatus } from '@dms/domain/lifecycle';
import { Rights, fromWireNames, toWireNames, type RightName } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { AppError } from '../platform/errors.js';
import { assertDocumentGuard, disposedError, type GuardKind } from './record-guards.js';
import { TenantDb } from '../platform/database.js';
import { WORKFLOW_GRANT_RIGHTS, grantMask } from './acl-grants.js';
import { RecentDocumentsService } from './recent-documents.service.js';

export interface DocumentRecord {
  id: string;
  folderId: string;
  name: string;
  status: DocumentStatus;
  processingStage: string | null;
  failureReason: string | null;
  currentVersionId: string | null;
  aclId: string;
  aclInherited: boolean;
  legalHold: boolean;
  isRecord: boolean;
  createdBy: string | null;
  ingestJobId: string | null;
  createdAt: Date;
  updatedAt: Date;
  rowVersion: number;
  /** Metadata template (T4.02). */
  templateId: string | null;
  /** ETag of the metadata (T4.02), separate from rowVersion. */
  metadataVersion: number;
}

export interface VersionRecord {
  id: string;
  documentId: string;
  versionNo: number;
  label: string | null;
  /** sha256 hex of the original (`file_blob (tenant_id, sha256)`). */
  originalBlobSha256: string;
  mime: string | null;
  sizeBytes: number | null;
  originalFilename: string | null;
  pageCount: number | null;
  comment: string | null;
  source: 'ingest' | 'checkin' | 'restore';
  /** For `source = 'restore'`: the version it copies (T3.01). */
  restoredFrom: number | null;
  ingestJobId: string | null;
  createdBy: string | null;
  createdAt: Date;
}

export interface LockRecord {
  lockedBy: string;
  lockedAt: Date;
  expiresAt: Date;
}

export interface DocumentAccess {
  document: DocumentRecord;
  /** The requested version (current by default); null only when `version: 'none'` or the doc has none yet. */
  version: VersionRecord | null;
  /** Unexpired lock, if any. */
  lock: LockRecord | null;
  /** Effective rights mask after overlays. */
  mask: number;
  rights: RightName[];
}

/** Required rights: a mask, one wire name or several (`'readContent'`, `['readMeta','download']`). */
export type RequiredRights = number | RightName | readonly RightName[];

export interface LoadOptions {
  /** Version number, `'current'` (default) or `'none'`. A missing version number is 404. */
  version?: number | 'current' | 'none';
  /** Lock the document row (FOR UPDATE) — mutations. */
  forUpdate?: boolean;
  /** Evaluate rights without the "locked by someone else" overlay (checkout needs the raw right to report 409). */
  ignoreLock?: boolean;
  /**
   * Records guard (T14.03/T14.04): once the caller may read the document, refuse with 409 RECORD_FROZEN (records:
   * content, metadata and delete) or LEGAL_HOLD_ACTIVE (`delete`) before the rights check, so the caller learns why
   * instead of a bare 403 from the record overlay.
   */
  guard?: GuardKind;
}

export function requiredMask(r: RequiredRights): number {
  if (typeof r === 'number') return r;
  return fromWireNames(typeof r === 'string' ? [r] : r);
}

/**
 * The only loader for a single document (T1.02; CONC §6.1 single enforcement point). Resolves rights from the
 * document's effective ACL, applies the status/lock/hold overlays, and throws 404 without READ_META, 403
 * `ACL_DENIED` otherwise (denials audited in their own transaction). PIPE's content read API uses it too.
 */
@Injectable()
export class DocumentAccessService {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly recents: RecentDocumentsService,
  ) {}

  /** In a new read-only transaction. */
  load(documentId: string, required: RequiredRights, opts: LoadOptions = {}): Promise<DocumentAccess> {
    return this.db.read((trx) => this.loadIn(trx, documentId, required, opts));
  }

  /** In the caller's transaction. */
  async loadIn(trx: Tx, documentId: string, required: RequiredRights, opts: LoadOptions = {}): Promise<DocumentAccess> {
    const principal = this.ctx.requirePrincipal();
    const document = await selectDocument(trx, documentId, opts.forUpdate ?? false);
    if (!document) throw new AppError('NOT_FOUND', 'Document not found');
    const lock = await selectLock(trx, documentId);
    const ps = this.authz.principalSetOf(principal);
    let acl = await this.authz.maskForAcl(trx, document.aclId, ps);
    // Temporary workflow grants (T13.03): the assignee of an open task may read the document even without ACL rights.
    if ((acl & WORKFLOW_GRANT_RIGHTS) !== WORKFLOW_GRANT_RIGHTS) acl |= await grantMask(trx, documentId, ps);
    const glass = this.authz.hasPermission(principal, 'acl.break_glass') && (await hasBreakGlassGrant(trx, principal.userId, documentId));
    const mask = applyDocumentOverlays(withBreakGlass(acl, glass), {
      status: document.status,
      createdBy: document.createdBy,
      legalHold: document.legalHold,
      lockedBy: opts.ignoreLock ? null : (lock?.lockedBy ?? null),
      userId: principal.userId,
      seesCapture: this.authz.hasPermission(principal, 'capture.review'),
    });
    const need = requiredMask(required);
    // A disposed document keeps its stub (READ_META); its content is gone.
    if (document.status === 'disposed' && (mask & Rights.READ_META) !== 0 && (need & ~Rights.READ_META) !== 0) throw disposedError();
    if (opts.guard && (mask & Rights.READ_META) !== 0) await assertDocumentGuard(trx, document, opts.guard);
    const decision = decide(mask, need);
    if (decision !== 'allow') {
      await this.audit.recordDenied({
        action: 'document.access_denied',
        resourceType: 'document',
        resourceId: documentId,
        documentId,
        details: { required: toWireNames(need), held: toWireNames(mask) },
      });
      if (decision === 'not_found') throw new AppError('NOT_FOUND', 'Document not found');
      throw new AppError('ACL_DENIED', 'You do not have the rights needed on this document');
    }
    const v = opts.version ?? 'current';
    let version: VersionRecord | null = null;
    if (v === 'current') {
      version = document.currentVersionId ? await selectVersion(trx, documentId, { id: document.currentVersionId }) : null;
    } else if (v !== 'none') {
      version = await selectVersion(trx, documentId, { no: v });
      if (!version) throw new AppError('NOT_FOUND', `Version ${v} not found`);
    }
    return { document, version, lock, mask, rights: toWireNames(mask) };
  }

  /**
   * Content view (pages, text, inline content): deduplicated `document.viewed` audit (D-11), and the user's
   * recent documents (T3.02).
   */
  async recordView(access: DocumentAccess, details: Record<string, unknown> = {}): Promise<boolean> {
    const versionNo = access.version?.versionNo ?? null;
    const [recorded] = await Promise.all([
      this.audit.recordView({ documentId: access.document.id, versionNo, details }),
      this.recents.touch(access.document.id, versionNo),
    ]);
    return recorded;
  }

  /** Every download is audited (`document.downloaded`) and counts as a view for recent documents. */
  async recordDownload(access: DocumentAccess, details: Record<string, unknown> = {}): Promise<void> {
    await this.recents.touch(access.document.id, access.version?.versionNo ?? null);
    await this.audit.recordStandalone({
      action: 'document.downloaded',
      resourceType: 'document',
      resourceId: access.document.id,
      documentId: access.document.id,
      versionNo: access.version?.versionNo ?? null,
      details,
    });
  }
}

// ---- row access (repository-internal; other contexts go through the services) ----

export async function selectDocument(trx: Tx, id: string, forUpdate: boolean): Promise<DocumentRecord | undefined> {
  let q = trx
    .selectFrom('document')
    .select([
      'id',
      'folder_id',
      'name',
      'status',
      'processing_stage',
      'failure_reason',
      'current_version_id',
      'acl_id',
      'acl_inherited',
      'legal_hold',
      'is_record',
      'created_by',
      'ingest_job_id',
      'created_at',
      'updated_at',
      'row_version',
      'template_id',
      'metadata_version',
    ])
    .where('id', '=', id)
    .where('deleted_at', 'is', null);
  if (forUpdate) q = q.forUpdate();
  const r = await q.executeTakeFirst();
  return r ? toDocumentRecord(r) : undefined;
}

export function toDocumentRecord(r: {
  id: string;
  folder_id: string;
  name: string;
  status: DocumentStatus;
  processing_stage: string | null;
  failure_reason: string | null;
  current_version_id: string | null;
  acl_id: string;
  acl_inherited: boolean;
  legal_hold: boolean;
  is_record: boolean;
  created_by: string | null;
  ingest_job_id: string | null;
  created_at: Date;
  updated_at: Date;
  row_version: number;
  template_id: string | null;
  metadata_version: number;
}): DocumentRecord {
  return {
    id: r.id,
    folderId: r.folder_id,
    name: r.name,
    status: r.status,
    processingStage: r.processing_stage,
    failureReason: r.failure_reason,
    currentVersionId: r.current_version_id,
    aclId: r.acl_id,
    aclInherited: r.acl_inherited,
    legalHold: r.legal_hold,
    isRecord: r.is_record,
    createdBy: r.created_by,
    ingestJobId: r.ingest_job_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    rowVersion: r.row_version,
    templateId: r.template_id,
    metadataVersion: r.metadata_version,
  };
}

const VERSION_COLUMNS = [
  'id',
  'document_id',
  'version_no',
  'label',
  'original_blob_sha256',
  'mime',
  'size_bytes',
  'original_filename',
  'page_count',
  'comment',
  'source',
  'restored_from_version_no',
  'ingest_job_id',
  'created_by',
  'created_at',
] as const;

export function versionQuery(trx: Tx) {
  return trx.selectFrom('document_version').select(VERSION_COLUMNS);
}

export async function selectVersion(trx: Tx, documentId: string, by: { id: string } | { no: number }): Promise<VersionRecord | null> {
  let q = versionQuery(trx).where('document_id', '=', documentId);
  q = 'id' in by ? q.where('id', '=', by.id) : q.where('version_no', '=', by.no);
  const r = await q.executeTakeFirst();
  return r ? toVersionRecord(r) : null;
}

export function toVersionRecord(r: {
  id: string;
  document_id: string;
  version_no: number;
  label: string | null;
  original_blob_sha256: string;
  mime: string | null;
  size_bytes: string | null;
  original_filename: string | null;
  page_count: number | null;
  comment: string | null;
  source: string;
  restored_from_version_no?: number | null;
  ingest_job_id: string | null;
  created_by: string | null;
  created_at: Date;
}): VersionRecord {
  return {
    id: r.id,
    documentId: r.document_id,
    versionNo: r.version_no,
    label: r.label,
    originalBlobSha256: r.original_blob_sha256,
    mime: r.mime,
    sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
    originalFilename: r.original_filename,
    pageCount: r.page_count,
    comment: r.comment,
    source: r.source as VersionRecord['source'],
    restoredFrom: r.restored_from_version_no ?? null,
    ingestJobId: r.ingest_job_id,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** An unexpired break-glass grant of the user on the document (D-16). */
export async function hasBreakGlassGrant(trx: Tx, userId: string, documentId: string): Promise<boolean> {
  const r = await trx
    .selectFrom('break_glass_grant')
    .select('id')
    .where('user_id', '=', userId)
    .where('document_id', '=', documentId)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return !!r;
}

/** The unexpired lock of a document, if any. */
export async function selectLock(trx: Tx, documentId: string): Promise<LockRecord | null> {
  const r = await trx
    .selectFrom('document_lock')
    .select(['locked_by', 'locked_at', 'expires_at'])
    .where('document_id', '=', documentId)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return r ? { lockedBy: r.locked_by, lockedAt: r.locked_at, expiresAt: r.expires_at } : null;
}
