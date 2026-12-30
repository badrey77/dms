import type { LegalHoldOutput, RetentionScheduleOutput, NotificationOutput, TaskCommentOutput, TaskOutput, WorkflowDefOutput, WorkflowInstanceOutput } from '../generated/model';
import type { AuditEvent, AuditExportOutput, DispositionBatchOutput, DispositionItemOutput, DispositionLogEntryOutput, DocumentDispositionOutput, ActivityEntry, Annotation, ReviewItem, CaptureSource, MaintenanceRun, Document, DocumentVersion, IngestJob, Stamp, Upload, UserSummary } from '../generated/model';
import type { FolderChildItem, IngestErrorCode, StageName } from '../phase1/types';
import { RIGHT_PRESETS, type Right } from '../phase2/types';
import type { Preferences } from '../generated/model';
import type { FieldValue, LinkType, MetadataHistoryEntry, Tag, Template, TemplateField } from '../generated/model';
import type { SavedSearchState } from '../phase5/types';
import type { MockFolderNode, MockTenant } from './data';
import { buildDirectory, MOCK_IDS, principalKey, principalKeys, type MockDirectory, type MockUser, type StoredEntry } from './identity';

/**
 * In-memory Phase 1 data for one mock tenant: folders (from `buildFolderStore`), documents with versions, lock
 * and activity, uploads, and ingest jobs that advance with time (one stage every `stageMs`), so the UI sees
 * "Processing" rows turn active, new versions appear after check-in, and EICAR uploads fail with MALWARE.
 */

export const ALL_RIGHTS = [
  'readMeta',
  'readContent',
  'download',
  'annotate',
  'editMeta',
  'editContent',
  'create',
  'delete',
  'manageAcl',
  'viewUnredacted',
  'redact',
  'startWorkflow',
  'manageRecords',
] as const satisfies Document['rights'];

export const BOB: UserSummary = { id: '0190f2a0-0000-7000-8000-000000000b0b', displayName: 'Bob Brown', email: 'bob@acme.test' };

export interface MockDoc {
  doc: Document;
  rowVersion: number;
  /** Ascending by versionNo. */
  versions: DocumentVersion[];
  /** Newest first. */
  activity: ActivityEntry[];
  /** `actor:version` → last view time, for the view dedupe (D-11). */
  lastViewed: Map<string, number>;
  /** Why processing failed (list field `failureReason`; on `Document` once the contract is regenerated). */
  failureReason?: string | null;
  /** Size in bytes of the current version's original, when known. */
  sizeBytes?: number | null;
  /** Set while the document is in the trash. */
  trash?: { at: string; by: UserSummary; previousStatus: Document['status'] } | null;
  /** versionNo → the version whose content it carries (a restored version points at its source; Phase 3). */
  contentRev?: Record<number, number>;
}

export interface MockUpload {
  upload: Upload;
  received: boolean;
}

export interface MockJob {
  job: IngestJob;
  createdMs: number;
  /** Number of stages already applied. */
  applied: number;
  failWith: IngestErrorCode | null;
  contentType: string;
  filename: string;
  comment: string | null;
}

export interface MockWorld {
  tenant: MockTenant;
  folders: Map<string, MockFolderNode>;
  folderVersions: Map<string, number>;
  documents: Map<string, MockDoc>;
  uploads: Map<string, MockUpload>;
  jobs: Map<string, MockJob>;
  /** Idempotency-Key → response body (uploads and ingest). */
  idempotency: Map<string, unknown>;
  seq: number;
  /** Users, groups and roles (Phase 2). */
  dir: MockDirectory;
  /** Explicit (non-inherited) ACLs by folder or document id; the root always has one (D-02 copy-on-break). */
  acls: Map<string, StoredEntry[]>;
  /** ACL change counter per resource: the ACL's ETag is `W/"<n>"`. */
  aclVersions: Map<string, number>;
  /** ACL ids, stable per explicit ACL (shared by the inheriting subtree). */
  aclIds: Map<string, string>;
  /** Phase 3: user id → `{documentId, at}` views, newest first (feeds `GET /me/recent-documents`). */
  views?: Map<string, Array<{ documentId: string; versionNo: number; at: string }>>;
  /** Phase 3: user id → preferences (`GET/PATCH /me/preferences`). */
  preferences?: Map<string, Preferences>;
  /** Phase 4: templates by id (fields inside, ordered). */
  templates?: Map<string, Template>;
  /** Phase 4: document id → template and values. */
  metadata?: Map<string, MockMetadata>;
  /** Phase 4: tags by id. */
  tags?: Map<string, Tag>;
  /** Phase 4: document id → tag ids. */
  docTags?: Map<string, string[]>;
  /** Phase 4: links by id. */
  links?: Map<string, MockLink>;
  /** Phase 4: document id → metadata history, newest first. */
  metaHistory?: Map<string, MetadataHistoryEntry[]>;
  /** Phase 5: saved searches by id. */
  savedSearches?: Map<string, MockSavedSearch>;
  /** Phase 5: high-severity admin audit rows (take ownership), newest first. */
  adminAudit?: Array<{ id: string; at: string; action: string; actor: UserSummary; resourceId: string; details: Record<string, unknown> }>;
  /** Phase 6: the stamp catalogue, annotations by id and bulk operations by id. */
  stamps?: Stamp[];
  annotations?: Map<string, Annotation>;
  operations?: Map<string, MockOperation>;
  /** Phase 9: review items by id (wire shape). */
  reviews?: Map<string, ReviewItem>;
  /** Phase 10: bulk import batches, capture sources and tenant maintenance runs (wire shapes, except the batch). */
  batches?: Map<string, MockBatch>;
  captureSources?: Map<string, CaptureSource>;
  maintenance?: MaintenanceRun[];
  /** Phase 12: workflow definitions, runs and tasks (see mocks/phase12engine.ts). */
  workflow?: WfState;
  /** Phase 14: retention schedules, their assignments, legal holds and declared records (see mocks/phase14.ts). */
  records?: RecordsState;
  /** Phase 15: disposition batches, stubs, the audit log (see mocks/phase15.ts). */
  disp?: DispState;
}

/** Phase 15 mock state (UI stream): dispositions, stubs of disposed documents, the audit log and its exports. Contract: docs/planning/phase15-interfaces.md. */
export interface MockDispBatch {
  batch: DispositionBatchOutput;
  items: DispositionItemOutput[];
  log: DispositionLogEntryOutput[];
}
export interface DispState {
  batches: MockDispBatch[];
  stubs: Record<string, DocumentDispositionOutput>;
  /** Newest first. */
  audit: AuditEvent[];
  exports: Record<string, { out: AuditExportOutput; polls: number; csv: string }>;
}

/** Phase 14: a legal hold with the documents it materialised (`source` as the API reports them). */
export interface MockHold extends LegalHoldOutput {
  items: Array<{ documentId: string; source: 'folder' | 'search' | 'document'; addedAt: string }>;
}

export interface RecordsState {
  schedules: RetentionScheduleOutput[];
  assignments: Array<{ scheduleId: string; targetType: 'template' | 'folder' | 'document'; targetId: string; createdAt: string }>;
  holds: MockHold[];
  /** document id -> who declared it a record and when. */
  declared: Record<string, { at: string; by: UserSummary }>;
}

/** Phase 12: a task with the users who may act on it and its comments. */
export interface WfTask {
  task: TaskOutput;
  /** User ids that may claim and complete it (the assignee, or the members of the group). */
  candidates: string[];
  comments: TaskCommentOutput[];
  stepName: string;
}

export interface WfState {
  defs: WorkflowDefOutput[];
  instances: WorkflowInstanceOutput[];
  tasks: WfTask[];
  /** Document id -> field values the conditions read. */
  fields: Record<string, Record<string, unknown>>;
  /** Group id -> name and member user ids. */
  groups: Array<{ id: string; name: string; members: string[] }>;
  /** Phase 13: in-app notifications (all users; the API returns the caller's) and per user email settings by event type. */
  notifications?: Array<NotificationOutput & { userId: string }>;
  notifSettings?: Record<string, Record<string, boolean>>;
}


/** Phase 10: a bulk import as stored; counts and row states follow the clock (`dms.mock.batchMs`). */
export interface MockBatch {
  id: string;
  name: string | null;
  rows: Array<{ lineNo: number; filePath: string; folderPath: string; templateKey: string | null; values: Record<string, string> }>;
  createdMs: number;
  submittedBy: string;
  cancelled: boolean;
}

/** Phase 6: a bulk operation as stored; the wire shape is derived on each poll. */
export interface MockOperation {
  id: string;
  type: 'move' | 'trash' | 'purge';
  status: 'queued' | 'running' | 'done' | 'partial' | 'failed';
  targetFolderId: string | null;
  requesterId: string;
  items: Array<{ documentId: string; status: 'pending' | 'done' | 'failed'; errorCode: string | null; message: string | null }>;
  polls: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Phase 5: a saved search as stored (the wire shape adds owner, `mine` and share names). */
export interface MockSavedSearch {
  id: string;
  name: string;
  query: SavedSearchState;
  ownerId: string;
  sharedWith: Array<{ type: 'user' | 'group'; id: string }>;
  createdAt: string;
  updatedAt: string;
}

/** A document's metadata as CORE stores it (wire values: money amounts as numbers, users as ids). */
export interface MockMetadata {
  templateId: string | null;
  values: Record<string, FieldValue>;
  /** Where each value came from (an absent key = typed by a user). */
  provenance?: Record<string, { source: 'user' | 'extraction' | 'import' | 'lookup' | 'review'; confidence: number | null }>;
  /** The metadata ETag (`W/"<metadataVersion>"`), separate from the document row version. */
  metadataVersion: number;
  updatedAt: string | null;
  updatedBy: UserSummary | null;
}

export interface MockLink {
  id: string;
  fromId: string;
  toId: string;
  type: LinkType;
  createdAt: string;
  createdBy: UserSummary;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();

export function newId(world: MockWorld): string {
  world.seq++;
  return `0190f2a0-0000-7000-8000-${(0xd0c000000000 + world.seq).toString(16).padStart(12, '0')}`;
}

export { etagOf } from '../phase1/types';

/** Mock page count: PDFs have 3 pages, TIFFs 2, other images 1. */
export function pageCountFor(contentType: string, filename: string): number {
  const name = filename.toLowerCase();
  if (contentType === 'application/pdf' || name.endsWith('.pdf')) return 3;
  if (contentType === 'image/tiff' || name.endsWith('.tif') || name.endsWith('.tiff')) return 2;
  return 1;
}

export function addActivity(world: MockWorld, md: MockDoc, action: string, actor: UserSummary | null, versionNo: number | null, details: Record<string, unknown> = {}) {
  md.activity.unshift({ id: newId(world), occurredAt: iso(), action, actor, versionNo, details });
}

/** The version whose content `versionNo` carries (itself unless it was restored from another one). */
export function contentRevision(md: MockDoc, versionNo: number): number {
  return md.contentRev?.[versionNo] ?? versionNo;
}

/**
 * A view of a version (page 1 image, or the PDF opened inline): audits `document.viewed` once per user, version and
 * minute (D-11 dedupe) and puts the document at the top of the user's recently viewed list.
 */
export function recordView(world: MockWorld, md: MockDoc, user: UserSummary, versionNo: number) {
  const key = `${user.id}:${versionNo}`;
  const last = md.lastViewed.get(key) ?? 0;
  if (Date.now() - last > 60_000) {
    md.lastViewed.set(key, Date.now());
    addActivity(world, md, 'document.viewed', user, versionNo);
  }
  world.views ??= new Map();
  const list = (world.views.get(user.id) ?? []).filter((v) => v.documentId !== md.doc.id);
  list.unshift({ documentId: md.doc.id, versionNo, at: iso() });
  world.views.set(user.id, list.slice(0, 50));
}

function touch(md: MockDoc) {
  md.rowVersion++;
  md.doc.updatedAt = iso();
}

export function bumpDoc(md: MockDoc) {
  touch(md);
}

interface NewDocInput {
  folderId: string;
  name: string;
  contentType: string;
  createdBy: UserSummary;
  status?: Document['status'];
  pageCount?: number;
  comment?: string | null;
  createdAtMs?: number;
}

export function createDoc(world: MockWorld, input: NewDocInput): MockDoc {
  const now = input.createdAtMs ?? Date.now();
  const id = newId(world);
  const version: DocumentVersion = {
    id: newId(world),
    versionNo: 1,
    label: null,
    mime: input.contentType,
    originalFilename: input.name,
    pageCount: input.pageCount ?? pageCountFor(input.contentType, input.name),
    sizeBytes: 0,
    comment: input.comment ?? null,
    source: 'ingest',
    restoredFrom: null,
    createdAt: iso(now),
    createdBy: input.createdBy,
  };
  const md: MockDoc = {
    doc: {
      id,
      folderId: input.folderId,
      name: input.name,
      status: input.status ?? 'active',
      processingStage: null,
      currentVersion: version,
      lock: null,
      legalHold: false,
      holds: [],
      isRecord: false,
      actions: openActions(),
      failureReason: null,
      rights: [...ALL_RIGHTS],
      template: null,
      rowVersion: 1,
      createdAt: iso(now),
      updatedAt: iso(now),
      createdBy: input.createdBy,
    },
    rowVersion: 1,
    versions: [version],
    activity: [],
    lastViewed: new Map(),
  };
  md.activity.push({ id: newId(world), occurredAt: iso(now), action: 'document.created', actor: input.createdBy, versionNo: 1, details: {} });
  world.documents.set(id, md);
  return md;
}

export function addVersion(world: MockWorld, md: MockDoc, input: { contentType: string; filename: string; comment: string | null; by: UserSummary }) {
  const versionNo = (md.versions.at(-1)?.versionNo ?? 0) + 1;
  const version: DocumentVersion = {
    id: newId(world),
    versionNo,
    label: null,
    mime: input.contentType,
    originalFilename: input.filename,
    pageCount: pageCountFor(input.contentType, input.filename),
    sizeBytes: 0,
    comment: input.comment,
    source: 'checkin',
    restoredFrom: null,
    createdAt: iso(),
    createdBy: input.by,
  };
  md.versions.push(version);
  md.doc.currentVersion = version;
  md.doc.lock = null;
  touch(md);
  addActivity(world, md, 'document.checked_in', input.by, versionNo, input.comment ? { comment: input.comment } : {});
  return version;
}

/** Every guarded action allowed (no hold, no record), the default of a mock document (Phase 14). */
export function openActions(): Document['actions'] {
  const ok = { allowed: true, reason: null };
  return { delete: ok, checkOut: ok, checkIn: ok, editContent: ok, editMetadata: ok, redact: ok, restoreVersion: ok };
}

export function toChildItem(md: MockDoc, rights: Right[] = md.doc.rights): FolderChildItem {
  return {
    kind: 'document',
    id: md.doc.id,
    name: md.doc.name,
    updatedAt: md.doc.updatedAt,
    rights,
    lock: md.doc.lock,
    status: md.doc.status,
    processingStage: md.doc.processingStage,
    legalHold: md.doc.legalHold,
    holds: md.doc.holds,
    isRecord: md.doc.isRecord,
    actions: md.doc.actions,
    failureReason: md.failureReason ?? null,
    rowVersion: md.rowVersion,
    currentVersionNo: md.doc.currentVersion?.versionNo ?? null,
    mime: md.doc.currentVersion?.mime ?? null,
    pageCount: md.doc.currentVersion?.pageCount ?? null,
    sizeBytes: md.sizeBytes ?? null,
  };
}

/** Folders first, then documents, each by name (like the API). Rows without READ_META are omitted. */
export function childrenOf(world: MockWorld, folderId: string, user?: MockUser): FolderChildItem[] {
  const node = world.folders.get(folderId);
  if (!node) return [];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const rightsOf = (kind: 'folder' | 'document', id: string) => (user ? rightsFor(world, user, kind, id) : [...ALL_RIGHTS]);
  const folders: FolderChildItem[] = node.children
    .filter((c) => c.kind === 'folder')
    .map((c) => ({ ...c, rights: rightsOf('folder', c.id), rowVersion: world.folderVersions.get(c.id) ?? 1 }))
    .filter((c) => c.rights.includes('readMeta'))
    .sort(byName);
  const docs = [...world.documents.values()]
    .filter((md) => md.doc.folderId === folderId && md.doc.status !== 'trashed')
    .map((md) => toChildItem(md, rightsOf('document', md.doc.id)))
    .filter((c) => c.rights.includes('readMeta'))
    .sort(byName);
  return [...folders, ...docs];
}

/* ------------------------------------------------------------------ ACL evaluation (D-02) */

/** The resource whose explicit ACL applies to (kind, id): itself, or the nearest ancestor folder with one. */
export function aclSourceOf(world: MockWorld, kind: 'folder' | 'document', id: string): string | null {
  let folderId: string | null | undefined;
  if (kind === 'document') {
    if (world.acls.has(id)) return id;
    folderId = world.documents.get(id)?.doc.folderId;
  } else {
    folderId = id;
  }
  while (folderId) {
    if (world.acls.has(folderId)) return folderId;
    folderId = world.folders.get(folderId)?.parentId;
  }
  return null;
}

/** Folder an inheriting resource would inherit from (its parent's ACL source). */
export function parentAclSourceOf(world: MockWorld, kind: 'folder' | 'document', id: string): string | null {
  const parent = kind === 'document' ? world.documents.get(id)?.doc.folderId : world.folders.get(id)?.parentId;
  return parent ? aclSourceOf(world, 'folder', parent) : null;
}

export function effectiveEntries(world: MockWorld, kind: 'folder' | 'document', id: string): StoredEntry[] {
  const src = aclSourceOf(world, kind, id);
  return src ? (world.acls.get(src) ?? []) : [];
}

/** Effective rights of `keys` (a principal set) on a resource, with the document overlays (lock held by another). */
export function rightsForKeys(world: MockWorld, keys: Set<string>, kind: 'folder' | 'document', id: string, userId?: string): Right[] {
  const set = new Set<Right>();
  for (const e of effectiveEntries(world, kind, id)) if (keys.has(principalKey(e.type, e.id))) for (const r of e.rights) set.add(r);
  if (kind === 'document') {
    const md = world.documents.get(id);
    if (md?.doc.lock && md.doc.lock.lockedBy.id !== userId) set.delete('editContent');
  }
  return ALL_RIGHTS.filter((r) => set.has(r));
}

export function rightsFor(world: MockWorld, user: MockUser, kind: 'folder' | 'document', id: string): Right[] {
  return rightsForKeys(world, principalKeys(user), kind, id, user.user.id);
}

export function setAcl(world: MockWorld, id: string, entries: StoredEntry[] | null) {
  if (entries) {
    world.acls.set(id, entries);
    // Derived, so seeding ACLs does not shift the (deterministic) document id sequence.
    if (!world.aclIds.has(id)) world.aclIds.set(id, `acl-${id}-${world.aclVersions.get(id) ?? 1}`);
  } else {
    world.acls.delete(id);
    world.aclIds.delete(id);
  }
  world.aclVersions.set(id, (world.aclVersions.get(id) ?? 1) + 1);
}

/* ------------------------------------------------------------------ ingest simulation */

const PROFILE_STAGES: Record<'minimal' | 'new_version' | 'full', StageName[]> = {
  minimal: ['scan', 'register', 'normalize', 'file'],
  full: ['scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'extract', 'validate', 'file'],
  new_version: ['scan', 'register', 'normalize', 'cleanup', 'ocr', 'file'],
};

export function createJob(
  world: MockWorld,
  input: {
    upload: Upload;
    targetFolderId?: string;
    targetDocumentId?: string;
    comment?: string;
    submittedBy: UserSummary;
    source: IngestJob['source'];
  },
): MockJob {
  const now = Date.now();
  const lower = input.upload.filename.toLowerCase();
  // Phase 8: names like an OCR demo (`ocr`, `arabic`), Office files and e-mail run the `full` profile (cleanup, ocr, then the
  // Phase 9 stages, skipped for now); `ocrfail` fails at `ocr` with OCR_FAILED. Other names keep the Phase 1 `minimal` run.
  const full = !input.targetDocumentId && /ocr|arabic|\.docx$|\.eml$/.test(lower);
  const profile = input.targetDocumentId ? 'new_version' : full ? 'full' : 'minimal';
  const job: IngestJob = {
    id: newId(world),
    status: 'queued',
    filename: input.upload.filename,
    profile,
    source: input.source,
    stage: null,
    stages: PROFILE_STAGES[profile],
    targetFolderId: input.targetFolderId ?? null,
    targetDocumentId: input.targetDocumentId ?? null,
    documentId: null,
    versionNo: null,
    submittedBy: input.submittedBy.id,
    items: [
      { uploadId: input.upload.id, role: 'primary', orderNo: 0, filename: input.upload.filename, sha256: null, mimeType: null },
    ],
    runs: [],
    errors: [],
    result: null,
    failure: null,
    retryable: false,
    cancellable: true,
    createdAt: iso(now),
    updatedAt: iso(now),
    completedAt: null,
  };
  const mj: MockJob = {
    job,
    createdMs: now,
    applied: 0,
    failWith: lower.includes('eicar') ? 'MALWARE' : lower.includes('ocrfail') ? 'OCR_FAILED' : lower.includes('convfail') ? 'CONVERSION_FAILED' : null,
    contentType: input.upload.contentType,
    filename: input.upload.filename,
    comment: input.comment ?? null,
  };
  world.jobs.set(job.id, mj);
  return mj;
}

/** Where a mock failure happens: OCR and conversion errors at their stage, everything else at `scan`. */
const failStageOf = (code: IngestErrorCode | null): StageName => (code === 'OCR_FAILED' ? 'ocr' : code === 'CONVERSION_FAILED' ? 'normalize' : 'scan');

function applyStage(world: MockWorld, mj: MockJob, stage: StageName, submitter: UserSummary) {
  const { job } = mj;
  const at = iso();
  const office = /\.(docx|eml)$/i.test(mj.filename);
  const skipped = ['classify', 'extract', 'validate'].includes(stage) || (office && (stage === 'cleanup' || stage === 'ocr'));
  const run = { stage, attempt: 1, status: (skipped ? 'skipped' : 'done') as 'done' | 'skipped', startedAt: at, finishedAt: at, error: null };

  if (mj.failWith && stage === (failStageOf(mj.failWith))) {
    const error = {
      stage,
      code: mj.failWith,
      message: mj.failWith === 'MALWARE' ? 'Malware detected (Eicar-Test-Signature)' : mj.failWith === 'OCR_FAILED' ? 'OCR failed: unreadable page' : mj.failWith === 'CONVERSION_FAILED' ? 'The document could not be converted' : 'Processing failed',
      attempt: 1,
      retryable: false,
      at,
    };
    job.runs.push({ ...run, status: 'failed', error });
    job.errors.push(error);
    job.status = 'failed';
    job.stage = stage;
    // T2.20: malware (and the other scan verdicts) is final: Retry disabled.
    job.failure = { code: error.code, message: error.message, stage, at };
    job.retryable = false;
    job.completedAt = at;
    return;
  }
  job.runs.push(run);

  if (stage === 'register') {
    if (job.targetFolderId) {
      const md = createDoc(world, {
        folderId: job.targetFolderId,
        name: mj.filename,
        contentType: mj.contentType,
        createdBy: submitter,
        status: 'processing',
        comment: mj.comment,
      });
      md.doc.processingStage = 'normalize';
      job.documentId = md.doc.id;
      job.versionNo = 1;
    } else if (job.targetDocumentId) {
      const md = world.documents.get(job.targetDocumentId);
      if (md) {
        const v = addVersion(world, md, { contentType: mj.contentType, filename: mj.filename, comment: mj.comment, by: submitter });
        md.doc.status = 'processing';
        md.doc.processingStage = 'normalize';
        job.documentId = md.doc.id;
        job.versionNo = v.versionNo;
      }
    }
  }
  const md = job.documentId ? world.documents.get(job.documentId) : undefined;
  if (md && stage !== 'register' && stage !== 'file') {
    const next = job.stages[job.stages.indexOf(stage) + 1];
    md.doc.processingStage = next ?? null;
  }
  if (stage === 'file' && md) {
    md.doc.status = 'active';
    md.doc.processingStage = null;
    bumpDoc(md);
  }
}

/**
 * Advances a job to where it should be after `stageMs` per stage. Idempotent. `holdStage` (knob `dms.mock.holdStage`) keeps the job
 * waiting before that stage, whatever the clock says, so a test can observe an intermediate state without racing the timer.
 */
export function tickJob(world: MockWorld, mj: MockJob, stageMs: number, submitter: UserSummary, now = Date.now(), holdStage?: StageName | null) {
  const { job } = mj;
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return;
  const held = holdStage ? job.stages.indexOf(holdStage) : -1;
  const cap = held >= 0 ? held : job.stages.length;
  const due = Math.min(Math.floor((now - mj.createdMs) / Math.max(stageMs, 1)) + (stageMs <= 0 ? job.stages.length : 0), cap);
  // applyStage mutates job.status; read it through a helper so TS does not keep the narrowing from above.
  const failed = () => (job.status as IngestJob['status']) === 'failed';
  while (mj.applied < due && !failed()) {
    const stage = job.stages[mj.applied];
    if (!stage) break;
    applyStage(world, mj, stage, submitter);
    mj.applied++;
  }
  if (!failed()) {
    if (mj.applied >= job.stages.length) {
      job.status = 'completed';
      job.stage = job.stages.at(-1) ?? null;
      job.cancellable = false;
      job.completedAt ??= iso(now);
    } else {
      job.status = mj.applied === 0 && now - mj.createdMs < stageMs / 2 ? 'queued' : 'running';
      job.stage = job.stages[mj.applied] ?? null;
    }
  }
  job.updatedAt = iso(now);
}

/* ------------------------------------------------------------------ world */

function tenantIdOffset(slug: string): number {
  let h = 0;
  for (const c of slug) h = (h * 31 + c.charCodeAt(0)) % 0xfff;
  return (h + 1) * 0x10000000;
}

export type MockSample = boolean | 'phase2' | 'phase3' | 'phase4' | 'phase5' | 'phase6' | 'phase8' | 'phase9' | 'phase12' | 'phase14' | 'phase15';

export function createWorld(tenant: MockTenant, folders: Map<string, MockFolderNode>, sample: MockSample): MockWorld {
  const world: MockWorld = {
    tenant,
    folders,
    folderVersions: new Map(),
    documents: new Map(),
    uploads: new Map(),
    jobs: new Map(),
    idempotency: new Map(),
    // acme keeps the historical ids (tests pin them); other tenants get their own range, so an acme id is
    // never also a valid id in globex (cross-tenant "Not found", demo step 10).
    seq: tenant.slug === 'acme' ? 0 : tenantIdOffset(tenant.slug),
    dir: buildDirectory(tenant.slug),
    acls: new Map(),
    aclVersions: new Map(),
    aclIds: new Map(),
  };
  if (sample === 'phase2' || sample === 'phase3' || sample === 'phase4' || sample === 'phase5' || sample === 'phase6' || sample === 'phase8' || sample === 'phase9' || sample === 'phase12' || (sample === 'phase14' || sample === 'phase15')) {
    seedPhase2(world);
    if (sample !== 'phase2') seedPhase3(world);
    if (sample === 'phase4' || sample === 'phase5' || sample === 'phase6' || sample === 'phase8' || sample === 'phase9' || sample === 'phase12' || (sample === 'phase14' || sample === 'phase15')) seedPhase4(world);
    if (sample === 'phase5' || sample === 'phase6' || sample === 'phase8' || sample === 'phase9' || sample === 'phase12' || (sample === 'phase14' || sample === 'phase15')) seedPhase5(world);
    if (sample === 'phase6' || sample === 'phase8' || sample === 'phase9' || sample === 'phase12' || (sample === 'phase14' || sample === 'phase15')) seedPhase6(world);
    if (sample === 'phase8' || sample === 'phase9' || sample === 'phase12' || (sample === 'phase14' || sample === 'phase15')) seedPhase8(world);
    return world;
  }
  // Phase 1 seed (D-31): "everyone: Owner" on the root.
  setAcl(world, tenant.rootId, [{ type: 'everyone', id: null, rights: [...ALL_RIGHTS] }]);
  if (!sample) return world;

  // Sample documents in /Finance/Invoices/2026: an active PDF, one checked out by Bob, one that failed.
  const target = [...folders.values()].find((f) => f.path === '/Finance/Invoices/2026');
  if (target) {
    const day = 24 * 3600_000;
    const base = Date.parse('2026-11-02T09:30:00.000Z');
    createDoc(world, { folderId: target.id, name: 'INV-4471.pdf', contentType: 'application/pdf', createdBy: tenant.user, createdAtMs: base });
    const locked = createDoc(world, {
      folderId: target.id,
      name: 'Contract-2026.pdf',
      contentType: 'application/pdf',
      createdBy: BOB,
      createdAtMs: base + day,
    });
    locked.doc.lock = { lockedBy: BOB, lockedAt: iso(base + 2 * day), expiresAt: iso(base + 9 * day) };
    locked.rowVersion++;
    addActivity(world, locked, 'document.checked_out', BOB, 1);
    const failed = createDoc(world, {
      folderId: target.id,
      name: 'scan_0012.tif',
      contentType: 'image/tiff',
      createdBy: tenant.user,
      createdAtMs: base + 2 * day,
      status: 'failed',
    });
    failed.doc.currentVersion = { ...failed.versions[0]!, pageCount: null };
    failed.failureReason = 'Unsupported or corrupt file';
  }
  return world;
}

/* ------------------------------------------------------------------ Phase 2 seed (T2.90) */

const owner = (): Right[] => [...RIGHT_PRESETS.owner];

/**
 * Phase 2 demo seed (`dms.mock.sample=phase2`): root "everyone: Viewer, admins: Owner" (T2.01); Finance (finance
 * group: Owner) with Invoices and Archive; HR (hr group: Owner) with Policies; documents in each; one failed
 * retryable upload for the first user.
 */
function seedPhase2(world: MockWorld) {
  const { tenant, folders } = world;
  const root = folders.get(tenant.rootId)!;
  const adminRole = { type: 'role' as const, id: MOCK_IDS.roleAdmin, rights: owner() };
  setAcl(world, root.id, [{ type: 'everyone', id: null, rights: [...RIGHT_PRESETS.viewer] }, adminRole]);
  const at = Date.parse('2026-12-02T09:00:00.000Z');
  let n = 0;
  const folder = (parent: MockFolderNode, name: string) => {
    n++;
    const id = `${tenant.rootId.slice(0, 24)}${String(200 + n).padStart(12, '0')}`;
    const node: MockFolderNode = {
      id,
      name,
      parentId: parent.id,
      path: `${parent.path === '/' ? '' : parent.path}/${name}`,
      createdAt: iso(at),
      rights: [...ALL_RIGHTS],
      rowVersion: 1,
      children: [],
    };
    folders.set(id, node);
    parent.children.push({ kind: 'folder', id, name, updatedAt: iso(at), rights: [...ALL_RIGHTS] });
    return node;
  };
  const finance = folder(root, 'Finance');
  const invoices = folder(finance, 'Invoices');
  folder(finance, 'Archive');
  const hr = folder(root, 'HR');
  folder(hr, 'Policies');
  setAcl(world, finance.id, [{ type: 'group', id: MOCK_IDS.groupFinance, rights: owner() }, adminRole]);
  setAcl(world, hr.id, [{ type: 'group', id: MOCK_IDS.groupHr, rights: owner() }, adminRole]);

  const first = world.dir.users[0]!.user;
  const second = world.dir.users[1]?.user ?? first;
  const pdf = 'application/pdf';
  createDoc(world, { folderId: finance.id, name: 'Budget-2027.pdf', contentType: pdf, createdBy: first, createdAtMs: at });
  createDoc(world, { folderId: finance.id, name: 'Q4-report.pdf', contentType: pdf, createdBy: first, createdAtMs: at + 60_000 });
  createDoc(world, { folderId: invoices.id, name: 'INV-4471.pdf', contentType: pdf, createdBy: first, createdAtMs: at + 120_000 });
  createDoc(world, { folderId: hr.id, name: 'Employee-handbook.pdf', contentType: pdf, createdBy: second, createdAtMs: at + 180_000 });

  // A failed upload that may be retried (STAGE_TIMEOUT is retryable) for "My uploads".
  const upload: Upload = {
    id: newId(world),
    status: 'consumed',
    filename: 'scan-batch-07.tif',
    size: 1024,
    contentType: 'image/tiff',
    createdAt: iso(at),
    expiresAt: iso(at + 24 * 3600_000),
  };
  const mj = createJob(world, { upload, targetFolderId: finance.id, submittedBy: first, source: 'upload' });
  mj.createdMs = at;
  mj.applied = mj.job.stages.length;
  const error = { stage: 'normalize' as const, code: 'STAGE_TIMEOUT' as const, message: 'normalize timed out', attempt: 3, retryable: true, at: iso(at + 5000) };
  Object.assign(mj.job, {
    status: 'failed',
    stage: 'normalize',
    errors: [error],
    failure: { code: error.code, message: error.message, stage: error.stage, at: error.at },
    retryable: true,
    cancellable: true,
    createdAt: iso(at),
    updatedAt: iso(at + 5000),
    completedAt: iso(at + 5000),
  });
}

/* ------------------------------------------------------------------ Phase 3 seed (T3.90) */

/**
 * Phase 3 demo seed (`dms.mock.sample=phase3`) on top of Phase 2: "Annual report.pdf" (120 pages, mentions
 * "revenue") in Finance, and INV-4471.pdf with a second version (v1 and v2 differ in content).
 */
function seedPhase3(world: MockWorld) {
  const finance = [...world.folders.values()].find((f) => f.path === '/Finance');
  const first = world.dir.users[0]!.user;
  const at = Date.parse('2026-12-03T09:00:00.000Z');
  if (finance) {
    createDoc(world, { folderId: finance.id, name: 'Annual report.pdf', contentType: 'application/pdf', createdBy: first, createdAtMs: at, pageCount: 120 });
  }
  const invoice = [...world.documents.values()].find((md) => md.doc.name === 'INV-4471.pdf');
  if (invoice) {
    const v2 = addVersion(world, invoice, { contentType: 'application/pdf', filename: 'INV-4471.pdf', comment: 'Corrected VAT', by: first });
    v2.pageCount = 3;
  }
}

/* ------------------------------------------------------------------ Phase 8 seed */

/**
 * Phase 8 demo seed (`dms.mock.sample=phase8`) on top of Phase 6: scans with OCR text in Finance (`scan-arabic-letter.tif` in Arabic,
 * `scan-contract-ocr.tif` in English, `memo.docx`) and three failed jobs of Bob for the pipeline monitor (OCR_FAILED at ocr,
 * CONVERSION_FAILED at normalize, and an ocr failure).
 */
function seedPhase8(world: MockWorld) {
  const at = Date.parse('2026-12-08T09:00:00.000Z');
  const finance = [...world.folders.values()].find((f) => f.path === '/Finance')!;
  const alice = world.dir.users[0]!.user;
  const bob = world.dir.users.find((u) => u.username === 'bob')?.user ?? alice;
  createDoc(world, { folderId: finance.id, name: 'scan-arabic-letter.tif', contentType: 'image/tiff', createdBy: alice, createdAtMs: at, pageCount: 1 });
  createDoc(world, { folderId: finance.id, name: 'scan-contract-ocr.tif', contentType: 'image/tiff', createdBy: alice, createdAtMs: at, pageCount: 1 });
  for (const name of ['ocrfail-lease-scan.tif', 'convfail-report.docx', 'ocrfail-receipt-ocr.tif']) {
    const id = newId(world);
    const upload: Upload = {
      id,
      filename: name,
      contentType: name.endsWith('.docx') ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'image/tiff',
      size: 2_400_000,
      status: 'consumed',
      expiresAt: iso(at + 86_400_000),
    } as Upload;
    world.uploads.set(id, { upload, received: true });
    const mj = createJob(world, { upload, targetFolderId: finance.id, submittedBy: bob, source: 'upload' });
    mj.createdMs = at;
    tickJob(world, mj, 0, bob, at + 1000);
  }
}

/* ------------------------------------------------------------------ Phase 4 seed (T4.90) */

/**
 * Phase 4 demo seed (`dms.mock.sample=phase4`) on top of Phase 3: scan-receipt.png in HR (the link target of demo
 * step 4), existing tags (q3, q4, paid, unpaid, urgent) and one template, "Contract", with a value on
 * Employee-handbook.pdf so its fields are in use. No "Invoice" template: demo step 1 creates it.
 */
function seedPhase4(world: MockWorld) {
  const hr = [...world.folders.values()].find((f) => f.path === '/HR');
  const first = world.dir.users[0]!.user;
  const at = Date.parse('2026-12-04T09:00:00.000Z');
  if (hr) createDoc(world, { folderId: hr.id, name: 'scan-receipt.png', contentType: 'image/png', createdBy: first, createdAtMs: at });
  world.tags = new Map();
  for (const name of ['q3', 'q4', 'paid', 'unpaid', 'urgent']) {
    const id = newId(world);
    world.tags.set(id, { id, name, color: null });
  }
  const templateId = newId(world);
  const field = (key: string, label: string, type: TemplateField['type'], extra: Partial<TemplateField> = {}): TemplateField => ({
    id: newId(world),
    key,
    label,
    type,
    required: false,
    multi: false,
    validation: {},
    defaultValue: null,
    help: null,
    searchable: true,
    position: 0,
    retired: false,
    inUse: false,
    extractionHints: null,
    ...extra,
  });
  const fields = [
    field('contract_no', 'Contract no', 'text', { required: true, validation: { regex: 'C-\\d+' } }),
    field('counterparty', 'Counterparty', 'text'),
    field('start_date', 'Start date', 'date', { required: true }),
    field('value', 'Value', 'money', { validation: { currency: 'EUR', min: 0 } }),
    field('kind', 'Kind', 'enum', { validation: { options: ['Employment', 'Supplier', 'Lease'].map((v) => ({ value: v, label: v })) } }),
    field('owner', 'Owner', 'user'),
    field('notes', 'Notes', 'longtext'),
  ].map((f, i) => ({ ...f, position: i }));
  world.templates = new Map([
    [
      templateId,
      {
        id: templateId,
        key: 'contract',
        name: 'Contract',
        description: 'Employment, supplier and lease contracts',
        docType: null,
        status: 'active',
        fields,
        inUse: true,
        classificationRules: null,
        extractionHints: null,
        rowVersion: 1,
        createdAt: iso(at),
        updatedAt: iso(at),
      },
    ],
  ]);
  const handbook = [...world.documents.values()].find((md) => md.doc.name === 'Employee-handbook.pdf');
  if (handbook) {
    handbook.doc.template = { id: templateId, key: 'contract', name: 'Contract', status: 'active' };
    world.metadata = new Map([
      [
        handbook.doc.id,
        {
          templateId,
          values: { contract_no: 'C-100', counterparty: 'Acme staff', start_date: '2026-01-01', kind: 'Employment' },
          metadataVersion: 2,
          updatedAt: iso(at),
          updatedBy: first,
        },
      ],
    ]);
  }
}

/* ------------------------------------------------------------------ Phase 5 seed (T5.90) */

function addFolder(world: MockWorld, parent: MockFolderNode, name: string, at: number): MockFolderNode {
  const id = `${world.tenant.rootId.slice(0, 24)}${String(300 + world.folders.size).padStart(12, '0')}`;
  const node: MockFolderNode = {
    id,
    name,
    parentId: parent.id,
    path: `${parent.path === '/' ? '' : parent.path}/${name}`,
    createdAt: iso(at),
    rights: [...ALL_RIGHTS],
    rowVersion: 1,
    children: [],
  };
  world.folders.set(id, node);
  parent.children.push({ kind: 'folder', id, name, updatedAt: iso(at), rights: [...ALL_RIGHTS] });
  return node;
}

/** Invoices of the Phase 5 seed: number, vendor, amount (EUR), date, tags. */
const PHASE5_INVOICES: Array<[number, 'Acme SA' | 'Globex Ltd' | 'Initech Inc', number, string, string[]]> = [
  [5001, 'Acme SA', 1240, '2026-01-14', ['paid']],
  [5002, 'Acme SA', 3480, '2026-02-03', ['paid', 'q1']],
  [5003, 'Globex Ltd', 2200, '2026-02-21', ['unpaid']],
  [5004, 'Acme SA', 4999, '2026-03-09', ['unpaid']],
  [5005, 'Acme SA', 760, '2026-03-30', ['paid']],
  [5006, 'Initech Inc', 1890, '2026-04-12', ['paid']],
  [5007, 'Acme SA', 5600, '2026-05-02', ['unpaid', 'urgent']],
  [5008, 'Globex Ltd', 4100, '2026-05-19', ['paid']],
  [5009, 'Acme SA', 2750, '2026-06-07', ['unpaid']],
  [5010, 'Acme SA', 1015, '2026-06-28', ['paid', 'q3']],
  [5011, 'Initech Inc', 9800, '2026-07-15', ['unpaid']],
  [5012, 'Acme SA', 12500, '2026-08-01', ['paid']],
  [5013, 'Globex Ltd', 640, '2026-08-22', ['paid']],
  [5014, 'Acme SA', 4320, '2026-09-10', ['paid', 'q3']],
  [5015, 'Acme SA', 1999, '2026-10-05', ['unpaid', 'q4']],
  [5016, 'Globex Ltd', 3050, '2026-10-26', ['unpaid', 'q4']],
  [5017, 'Initech Inc', 450, '2026-11-14', ['paid', 'q4']],
  [5018, 'Acme SA', 2600, '2026-12-01', ['unpaid', 'q4']],
];

/**
 * Phase 5 demo seed (`dms.mock.sample=phase5`) on top of Phase 4, about 30 searchable documents: an active "Invoice"
 * template (invoice_no, vendor, date, amount), 18 invoices in Finance / Invoices 2026 (Acme SA, Globex Ltd, Initech
 * Inc; tags paid / unpaid / q1–q4 / urgent), an archived invoice, HR documents, and "HR / Private" whose ACL gives
 * only the hr group access (no Administrator entry: "No admin access" in Admin → Folders until taken over).
 */
function seedPhase5(world: MockWorld) {
  const at = Date.parse('2026-12-05T09:00:00.000Z');
  const byPath = (p: string) => [...world.folders.values()].find((f) => f.path === p);
  const finance = byPath('/Finance')!;
  const archive = byPath('/Finance/Archive')!;
  const hr = byPath('/HR')!;
  const policies = byPath('/HR/Policies')!;
  const invoices = addFolder(world, finance, 'Invoices 2026', at);
  const privateHr = addFolder(world, hr, 'Private', at);
  setAcl(world, privateHr.id, [{ type: 'group', id: MOCK_IDS.groupHr, rights: owner() }]);

  const users = world.dir.users;
  const alice = users[0]!.user;
  const maria = users.find((u) => u.username === 'maria')?.user ?? alice;
  const bob = users.find((u) => u.username === 'bob')?.user ?? alice;

  // Tags (Phase 4 seeded q3 q4 paid unpaid urgent): + q1.
  world.tags ??= new Map();
  const tagId = (name: string) => {
    const found = [...world.tags!.values()].find((t) => t.name === name);
    if (found) return found.id;
    const id = newId(world);
    world.tags!.set(id, { id, name, color: null });
    return id;
  };

  const templateId = newId(world);
  const field = (key: string, label: string, type: TemplateField['type'], position: number, extra: Partial<TemplateField> = {}): TemplateField => ({
    id: newId(world),
    key,
    label,
    type,
    required: false,
    multi: false,
    validation: {},
    defaultValue: null,
    help: null,
    searchable: true,
    position,
    retired: false,
    inUse: true,
    extractionHints: null,
    ...extra,
  });
  world.templates ??= new Map();
  world.templates.set(templateId, {
    id: templateId,
    key: 'invoice',
    name: 'Invoice',
    description: 'Supplier invoices',
    docType: null,
    status: 'active',
    fields: [
      field('invoice_no', 'Invoice no', 'text', 0, { required: true, validation: { regex: 'INV-\\d+' } }),
      field('vendor', 'Vendor', 'text', 1),
      field('amount', 'Amount', 'money', 2, { validation: { currency: 'EUR', min: 0 } }),
      field('date', 'Date', 'date', 3, { required: true }),
    ],
    inUse: true,
    classificationRules: null,
    extractionHints: null,
    rowVersion: 1,
    createdAt: iso(at),
    updatedAt: iso(at),
  });
  const ref = { id: templateId, key: 'invoice', name: 'Invoice', status: 'active' as const };
  world.metadata ??= new Map();
  world.docTags ??= new Map();

  const pdf = 'application/pdf';
  const invoice = (folder: MockFolderNode, no: number, vendor: string, amount: number, date: string, tags: string[], by: UserSummary) => {
    const suffix = vendor === 'Acme SA' ? '' : ` ${vendor.split(' ')[0]}`;
    const md = createDoc(world, { folderId: folder.id, name: `INV-${no}${suffix}.pdf`, contentType: pdf, createdBy: by, createdAtMs: Date.parse(`${date}T10:00:00.000Z`) });
    md.doc.template = ref;
    world.metadata!.set(md.doc.id, {
      templateId,
      values: { invoice_no: `INV-${no}`, vendor, amount: { amount, currency: 'EUR' }, date },
      metadataVersion: 2,
      updatedAt: md.doc.updatedAt,
      updatedBy: by,
    });
    world.docTags!.set(md.doc.id, tags.map(tagId));
    return md;
  };
  PHASE5_INVOICES.forEach(([no, vendor, amount, date, tags], i) => invoice(invoices, no, vendor, amount, date, tags, i % 3 === 2 ? maria : alice));
  invoice(archive, 3990, 'Acme SA', 2100, '2025-11-20', ['paid'], alice);

  const doc = (folder: MockFolderNode, name: string, by: UserSummary, day: number, tags: string[] = []) => {
    const md = createDoc(world, { folderId: folder.id, name, contentType: pdf, createdBy: by, createdAtMs: at - day * 24 * 3600_000 });
    if (tags.length) world.docTags!.set(md.doc.id, tags.map(tagId));
    return md;
  };
  doc(finance, 'Vendor list.pdf', maria, 40);
  doc(hr, 'Leave policy 2026.pdf', bob, 60);
  doc(hr, 'Onboarding checklist.pdf', bob, 3);
  doc(policies, 'Travel policy.pdf', bob, 90);
  doc(privateHr, 'Salary review 2026.pdf', bob, 10, ['urgent']);
  doc(privateHr, 'Acme settlement.pdf', bob, 20);
}

/* ------------------------------------------------------------------ Phase 6 seed (T6.90) */

/**
 * Phase 6 demo seed (`dms.mock.sample=phase6`) on top of Phase 5: "ACME INV-4471.pdf" (Finance / Invoices 2026, v1 and
 * v2, "Total" and an IBAN in its text) with a note and a rectangle already on v1; Finance / "To file" with three
 * movable documents and one checked out by Bob (its move fails); Finance / "Archive 2026" as the move target.
 */
function seedPhase6(world: MockWorld) {
  const at = Date.parse('2026-12-06T09:00:00.000Z');
  const byPath = (p: string) => [...world.folders.values()].find((f) => f.path === p);
  const finance = byPath('/Finance')!;
  const invoices = byPath('/Finance/Invoices 2026')!;
  const alice = world.dir.users[0]!.user;
  const bob = world.dir.users.find((u) => u.username === 'bob')?.user ?? alice;
  const pdf = 'application/pdf';

  const inv = [...world.documents.values()].find((md) => md.doc.name === 'INV-4471.pdf');
  if (inv) {
    inv.doc.name = 'ACME INV-4471.pdf';
    inv.doc.folderId = invoices.id;
    const tagId = (name: string) => [...world.tags!.values()].find((t) => t.name === name)?.id;
    const template = [...world.templates!.values()].find((t) => t.key === 'invoice')!;
    inv.doc.template = { id: template.id, key: 'invoice', name: 'Invoice', status: 'active' };
    world.metadata!.set(inv.doc.id, {
      templateId: template.id,
      values: { invoice_no: 'INV-4471', vendor: 'Acme SA', amount: { amount: 1488, currency: 'EUR' }, date: '2026-11-02' },
      provenance: {
        invoice_no: { source: 'extraction', confidence: 0.96 },
        vendor: { source: 'extraction', confidence: 0.91 },
        amount: { source: 'extraction', confidence: 0.94 },
        date: { source: 'user', confidence: null },
      },
      metadataVersion: 2,
      updatedAt: inv.doc.updatedAt,
      updatedBy: alice,
    });
    world.docTags!.set(inv.doc.id, ['paid', 'q4'].map(tagId).filter((id): id is string => !!id));
    const author = { id: alice.id, displayName: alice.displayName, email: alice.email };
    const base = { documentId: inv.doc.id, versionNo: 1, author, canEdit: false, createdAt: iso(at), updatedAt: iso(at), rowVersion: 1 };
    world.annotations = new Map();
    const note: Annotation = {
      ...base,
      id: newId(world),
      page: 1,
      type: 'note',
      status: 'active',
      geometry: { page: 1, x: 0.6, y: 0.1, w: 0.2, h: 0.06 },
      payload: { text: 'Old VAT figure' },
      color: '#f5c518',
    };
    const rect: Annotation = {
      ...base,
      id: newId(world),
      page: 1,
      type: 'rectangle',
      status: 'active',
      geometry: { page: 1, x: 0.1, y: 0.2, w: 0.5, h: 0.05 },
      payload: {},
      color: '#2563eb',
    };
    world.annotations.set(note.id, note);
    world.annotations.set(rect.id, rect);
  }

  const toFile = addFolder(world, finance, 'To file', at);
  addFolder(world, finance, 'Archive 2026', at);
  for (const name of ['Receipt A.pdf', 'Receipt B.pdf', 'Receipt C.pdf']) createDoc(world, { folderId: toFile.id, name, contentType: pdf, createdBy: alice, createdAtMs: at });
  const locked = createDoc(world, { folderId: toFile.id, name: 'Contract draft.pdf', contentType: pdf, createdBy: alice, createdAtMs: at });
  locked.doc.lock = { lockedBy: bob, lockedAt: iso(at), expiresAt: iso(at + 365 * 24 * 3600_000) };
}
