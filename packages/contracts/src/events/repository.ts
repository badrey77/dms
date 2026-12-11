/**
 * Repository + lifecycle events (CORE, MASTER_PLAN §3.4). Thin payloads (ids, changed fields, rowVersion);
 * consumers re-read state. Frozen when the first consumer starts (search, Phase 5).
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

export const FolderCreated = defineEvent({
  type: 'folder.created',
  version: 1,
  aggregateType: 'folder',
  payload: z.object({ folderId: z.uuid(), parentId: z.uuid().nullable(), name: z.string(), rowVersion: z.number().int() }),
});

export const FolderRenamed = defineEvent({
  type: 'folder.renamed',
  version: 1,
  aggregateType: 'folder',
  payload: z.object({ folderId: z.uuid(), name: z.string(), oldName: z.string(), rowVersion: z.number().int() }),
});

/** Emitted by `registerFromIngest` for a new document (status `captured`, v1). */
export const DocumentCaptured = defineEvent({
  type: 'document.captured',
  version: 1,
  aggregateType: 'document',
  payload: z.object({
    documentId: z.uuid(),
    folderId: z.uuid(),
    versionId: z.uuid(),
    versionNo: z.number().int(),
    ingestJobId: z.uuid().nullable(),
    rowVersion: z.number().int(),
  }),
});

/** Shared payload of every status transition emitted by DocumentLifecycleService. */
export const LifecycleTransitionPayload = z.object({
  documentId: z.uuid(),
  from: z.string(),
  to: z.string(),
  /** Pipeline stage (processing_started) or null. */
  stage: z.string().nullable(),
  /** Failure code (processing_failed) or null. */
  reason: z.string().nullable(),
  rowVersion: z.number().int(),
});

const lifecycle = <T extends string>(type: T) =>
  defineEvent({ type, version: 1, aggregateType: 'document', payload: LifecycleTransitionPayload });

export const DocumentProcessingStarted = lifecycle('document.processing_started');
export const DocumentReviewRequired = lifecycle('document.review_required');
export const DocumentProcessingFailed = lifecycle('document.processing_failed');
export const DocumentFiled = lifecycle('document.filed');
export const DocumentActivated = lifecycle('document.activated');
export const DocumentRecordDeclared = lifecycle('document.record_declared');
export const DocumentDispositionDue = lifecycle('document.disposition_due');
export const DocumentDispositionRejected = lifecycle('document.disposition_rejected');
export const DocumentDisposed = lifecycle('document.disposed');
export const DocumentTrashed = lifecycle('document.trashed');
export const DocumentRestored = lifecycle('document.restored');

export const DocumentVersionCreated = defineEvent({
  type: 'document.version_created',
  version: 1,
  aggregateType: 'document',
  payload: z.object({
    documentId: z.uuid(),
    versionId: z.uuid(),
    versionNo: z.number().int(),
    source: z.enum(['ingest', 'checkin', 'restore']),
    ingestJobId: z.uuid().nullable(),
    rowVersion: z.number().int(),
    /** Only for `source: "restore"` (T3.01): the version that was copied (same blob). */
    restoredFromVersionNo: z.number().int().positive().optional(),
  }),
});

export const DocumentRenamed = defineEvent({
  type: 'document.renamed',
  version: 1,
  aggregateType: 'document',
  payload: z.object({ documentId: z.uuid(), name: z.string(), oldName: z.string(), rowVersion: z.number().int() }),
});

export const DocumentLocked = defineEvent({
  type: 'document.locked',
  version: 1,
  aggregateType: 'document',
  payload: z.object({ documentId: z.uuid(), lockedBy: z.uuid(), expiresAt: z.iso.datetime({ offset: true }) }),
});

export const DocumentUnlocked = defineEvent({
  type: 'document.unlocked',
  version: 1,
  aggregateType: 'document',
  payload: z.object({
    documentId: z.uuid(),
    previousHolder: z.uuid(),
    /** cancelled (holder), forced (someone else), checked_in (new version or release without file). */
    reason: z.enum(['cancelled', 'forced', 'checked_in']),
  }),
});

export const FolderMoved = defineEvent({
  type: 'folder.moved',
  version: 1,
  aggregateType: 'folder',
  payload: z.object({
    folderId: z.uuid(),
    fromParentId: z.uuid(),
    toParentId: z.uuid(),
    /** Folders in the moved subtree, the folder included (search re-projects folder_path). */
    subtreeFolders: z.number().int(),
    rowVersion: z.number().int(),
  }),
});

export const FolderTrashed = defineEvent({
  type: 'folder.trashed',
  version: 1,
  aggregateType: 'folder',
  payload: z.object({ folderId: z.uuid(), parentId: z.uuid(), rowVersion: z.number().int() }),
});

export const FolderRestored = defineEvent({
  type: 'folder.restored',
  version: 1,
  aggregateType: 'folder',
  payload: z.object({ folderId: z.uuid(), parentId: z.uuid(), rowVersion: z.number().int() }),
});

export const DocumentMoved = defineEvent({
  type: 'document.moved',
  version: 1,
  aggregateType: 'document',
  payload: z.object({ documentId: z.uuid(), fromFolderId: z.uuid(), toFolderId: z.uuid(), rowVersion: z.number().int() }),
});

export const REPOSITORY_EVENTS = [
  FolderCreated,
  FolderRenamed,
  DocumentCaptured,
  DocumentProcessingStarted,
  DocumentReviewRequired,
  DocumentProcessingFailed,
  DocumentFiled,
  DocumentActivated,
  DocumentRecordDeclared,
  DocumentDispositionDue,
  DocumentDispositionRejected,
  DocumentDisposed,
  DocumentTrashed,
  DocumentRestored,
  DocumentVersionCreated,
  DocumentRenamed,
  DocumentLocked,
  DocumentUnlocked,
  FolderMoved,
  FolderTrashed,
  FolderRestored,
  DocumentMoved,
] as const;
