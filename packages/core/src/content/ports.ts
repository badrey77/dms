import { Injectable } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import type { EventEnvelope } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';

/**
 * Narrow ports through which the PIPE contexts (content, capture, pipeline) use CORE services that land in
 * Phase 1 on the CORE stream (authorization v0 T1.02, audit v0 T1.03, outbox T1.04). Each port is bound to an
 * `Unwired*` placeholder that fails loudly; integration binds adapters over the real CORE services
 * (docs/planning/phase1-interfaces.md, "PIPE assumptions about CORE").
 *
 * Every method runs in the caller's tenant transaction (`trx`), like `CoreIngestPort`.
 */

/** A document version resolved for a content read (T1.28). */
export interface ContentVersionRef {
  documentId: string;
  documentName: string;
  versionId: string;
  versionNo: number;
  /** sha256 of the original (`file_blob`), as passed to `registerFromIngest`. */
  blobSha256: string;
  mime: string;
  originalFilename: string | null;
  /** The adapter's own handle (CORE `DocumentAccess`), handed back to `recordView` / `recordDownload`. */
  access?: unknown;
  /**
   * Wire names of the caller's effective rights on the document (`readContent`, `viewUnredacted`, ...). The Phase 11 content rules
   * read `viewUnredacted` from it; an adapter that does not set it is treated as a caller without that right.
   */
  rights?: readonly string[];
}

export type ContentRight = 'readContent' | 'download' | 'redact';

export interface PipeAccessPort {
  /**
   * `POST /ingest` into a folder: the user needs CREATE on it.
   * Throws `AppError('NOT_FOUND')` without READ_META, `AppError('ACL_DENIED')` without CREATE.
   */
  assertCanCreateInFolder(trx: Tx, userId: string, folderId: string): Promise<void>;
  /**
   * `POST /ingest` as a new version: EDIT_CONTENT on the document and the user holds its lock.
   * Throws NOT_FOUND / ACL_DENIED, or `AppError('DOCUMENT_LOCKED')` when it is not locked by this user.
   */
  assertCanAddVersion(trx: Tx, userId: string, documentId: string): Promise<void>;
  /**
   * Content reads through `DocumentAccessService` (the only resource loader, T1.02): 404 without READ_META,
   * 403 without `right` (status-visibility overlay included). `versionNo` undefined = current version.
   */
  loadVersion(
    trx: Tx,
    userId: string,
    documentId: string,
    right: ContentRight,
    versionNo?: number,
  ): Promise<ContentVersionRef>;
  /** `document.viewed`, deduplicated per user, document and version (CORE `DocumentAccessService.recordView`). */
  recordView(trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>): Promise<void>;
  /** `document.downloaded` (CORE `DocumentAccessService.recordDownload`). */
  recordDownload(trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>): Promise<void>;
  /**
   * Phase 2 (T2.20): a tenant-scoped system permission (D-16) of the caller, e.g. `ingest.read` to see and
   * `ingest.admin` / `admin.pipeline` to retry and cancel everyone's ingest jobs. CORE's authorization v1 (T2.03,
   * `AuthorizationService.hasPermission`: roles resolved by `PrincipalDirectory`, 60 s cache, NOTIFY
   * invalidation) owns the answer. Never grants content access.
   */
  hasPermission(principal: Principal, permission: string): Promise<boolean>;
  /**
   * Phase 9 (review queue): ids of the ACLs the principal can read (READ_META), for list queries over documents.
   * Optional: hand-built test adapters may omit it (then lists are not ACL-filtered, which only tests do).
   */
  readableAclIds?(trx: Tx, principal: Principal): Promise<string[]>;
}

export interface PipeAuditEntry {
  /** e.g. `upload.created`, `ingest.created`, `ingest.malware_detected`, `document.viewed`, `document.downloaded`. */
  action: string;
  /** Acting user; null for the system (pipeline without a user). */
  actorId: string | null;
  resourceType: 'upload' | 'ingest_job' | 'document' | 'review_item' | 'ingest_batch' | 'capture_source' | 'maintenance_run' | 'redaction_run' | 'text_reextract';
  resourceId: string;
  documentId?: string;
  versionNo?: number;
  details?: Record<string, unknown>;
}

export interface PipeAuditPort {
  /** Synchronous insert in the caller's transaction (D-11). View dedupe is the audit service's job. */
  record(trx: Tx, entry: PipeAuditEntry): Promise<void>;
}

export interface PipeEventsPort {
  /** Outbox write in the caller's transaction (T1.04 `emit(tx, evt)`); validated against the registry. */
  emit(trx: Tx, event: EventEnvelope): Promise<void>;
}

export const PIPE_ACCESS_PORT = Symbol('PipeAccessPort');
export const PIPE_AUDIT_PORT = Symbol('PipeAuditPort');
export const PIPE_EVENTS_PORT = Symbol('PipeEventsPort');

const unwired = (what: string) =>
  new AppError('NOT_IMPLEMENTED', `${what} is not wired yet (integration of CORE T1.02-T1.04)`);

@Injectable()
export class UnwiredPipeAccessPort implements PipeAccessPort {
  async assertCanCreateInFolder(): Promise<void> {
    throw unwired('Authorization (FolderAccess)');
  }
  async assertCanAddVersion(): Promise<void> {
    throw unwired('Authorization (DocumentAccessService)');
  }
  async loadVersion(): Promise<ContentVersionRef> {
    throw unwired('Authorization (DocumentAccessService)');
  }
  async recordView(): Promise<void> {
    throw unwired('DocumentAccessService.recordView');
  }
  async recordDownload(): Promise<void> {
    throw unwired('DocumentAccessService.recordDownload');
  }
  async hasPermission(): Promise<boolean> {
    throw unwired('Authorization (system permissions)');
  }
}

@Injectable()
export class UnwiredPipeAuditPort implements PipeAuditPort {
  async record(): Promise<void> {
    throw unwired('AuditService.record');
  }
}

@Injectable()
export class UnwiredPipeEventsPort implements PipeEventsPort {
  async emit(): Promise<void> {
    throw unwired('Outbox emit');
  }
}
