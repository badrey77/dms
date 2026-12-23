import { Injectable, Optional } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import type { EventEnvelope } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { OutboxWriter } from '@dms/events';
import { AuditService } from './audit/audit.service.js';
import type {
  ContentRight,
  ContentVersionRef,
  PipeAccessPort,
  PipeAuditEntry,
  PipeAuditPort,
  PipeEventsPort,
} from './content/ports.js';
import { AppError } from './platform/errors.js';
import { DocumentAccessService, requiredMask, type DocumentAccess } from './repository/document-access.service.js';
import { FolderAccess } from './repository/folder-access.js';
import { AuthorizationService } from './iam/authorization.service.js';
import type { Permission } from '@dms/domain/iam';

/**
 * The production bindings of PIPE's narrow ports (content/ports.ts) over the CORE services (integration of
 * T1.02-T1.04 with T1.20-T1.28). `PipeModule.forRoot` uses them unless a test passes its own.
 *
 * Authorization reads the request principal from `RequestContext` (as every CORE loader does); `userId` is
 * the same user and is only used for the lock-holder check.
 */
@Injectable()
export class CorePipeAccessAdapter implements PipeAccessPort {
  constructor(
    private readonly folders: FolderAccess,
    private readonly documents: DocumentAccessService,
    @Optional() private readonly authz?: AuthorizationService,
  ) {}

  async assertCanCreateInFolder(trx: Tx, _userId: string, folderId: string): Promise<void> {
    await this.folders.load(trx, folderId, requiredMask('create'));
  }

  async assertCanAddVersion(trx: Tx, userId: string, documentId: string): Promise<void> {
    // The raw right first (the lock overlay would turn "locked by someone else" into a 403).
    const access = await this.documents.loadIn(trx, documentId, 'editContent', { version: 'none', ignoreLock: true });
    // Same answers as CORE's check-in: no lock → CONFLICT, someone else's lock → DOCUMENT_LOCKED.
    if (!access.lock) throw new AppError('CONFLICT', 'Check the document out before adding a version');
    if (access.lock.lockedBy !== userId) throw new AppError('DOCUMENT_LOCKED', 'The document is checked out by someone else');
  }

  async loadVersion(trx: Tx, _userId: string, documentId: string, right: ContentRight, versionNo?: number): Promise<ContentVersionRef> {
    // Redacting needs to read the content too.
    const access = await this.documents.loadIn(trx, documentId, right === 'redact' ? ['readContent', 'redact'] : right, {
      version: versionNo ?? 'current',
      // A record's content is frozen: no redaction (T14.03).
      ...(right === 'redact' ? { guard: 'content' as const } : {}),
    });
    const v = access.version;
    if (!v) throw new AppError('NOT_FOUND', 'The document has no version yet');
    return {
      documentId: access.document.id,
      documentName: access.document.name,
      versionId: v.id,
      versionNo: v.versionNo,
      blobSha256: v.originalBlobSha256,
      mime: v.mime ?? 'application/octet-stream',
      originalFilename: v.originalFilename,
      access,
      rights: access.rights,
    };
  }

  // Views and downloads are written in their own transaction (D-11: they survive a failed stream).
  async recordView(_trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>): Promise<void> {
    await this.documents.recordView(ref.access as DocumentAccess, details);
  }

  async recordDownload(_trx: Tx, ref: ContentVersionRef, details: Record<string, unknown>): Promise<void> {
    await this.documents.recordDownload(ref.access as DocumentAccess, details);
  }

  /**
   * System permissions (D-16) through CORE's authorization v1 (T2.03): the principal's groups and roles are
   * resolved by `PrincipalDirectory` (60 s cache, `NOTIFY acl_cache` invalidation) and checked by
   * `AuthorizationService`. Without it (hand-built test adapters) the principal's own list is used.
   */
  async hasPermission(principal: Principal, permission: string): Promise<boolean> {
    if (this.authz) return this.authz.hasPermission(principal, permission as Permission);
    return principal.permissions.includes(permission);
  }

  async readableAclIds(trx: Tx, principal: Principal): Promise<string[]> {
    if (!this.authz) return [];
    return this.authz.readableAclIds(trx, this.authz.principalSetOf(principal));
  }
}

@Injectable()
export class CorePipeAuditAdapter implements PipeAuditPort {
  constructor(private readonly audit: AuditService) {}

  record(trx: Tx, e: PipeAuditEntry): Promise<void> {
    return this.audit.record(trx, {
      action: e.action,
      resourceType: e.resourceType,
      resourceId: e.resourceId,
      documentId: e.documentId ?? null,
      versionNo: e.versionNo ?? null,
      details: e.details ?? {},
      actor: e.actorId ? { type: 'user', id: e.actorId } : { type: 'system', id: null },
    });
  }
}

/** PIPE builds whole envelopes (`createEvent`); they are validated against the registry and written as-is. */
@Injectable()
export class CorePipeEventsAdapter implements PipeEventsPort {
  readonly #writer = new OutboxWriter();

  emit(trx: Tx, event: EventEnvelope): Promise<void> {
    return this.#writer.write(trx, event);
  }
}
