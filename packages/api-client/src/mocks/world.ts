import type { ActivityEntry, Document, DocumentVersion, IngestJob, Upload, UserSummary } from '../generated/model';
import type { FolderChildItem, IngestErrorCode, StageName } from '../phase1/types';
import type { MockFolderNode, MockTenant } from './data';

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
      failureReason: null,
      rights: [...ALL_RIGHTS],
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

export function toChildItem(md: MockDoc): FolderChildItem {
  return {
    kind: 'document',
    id: md.doc.id,
    name: md.doc.name,
    updatedAt: md.doc.updatedAt,
    rights: md.doc.rights,
    lock: md.doc.lock,
    status: md.doc.status,
    processingStage: md.doc.processingStage,
    legalHold: md.doc.legalHold,
    failureReason: md.failureReason ?? null,
    rowVersion: md.rowVersion,
    currentVersionNo: md.doc.currentVersion?.versionNo ?? null,
    mime: md.doc.currentVersion?.mime ?? null,
    pageCount: md.doc.currentVersion?.pageCount ?? null,
    sizeBytes: md.sizeBytes ?? null,
  };
}

/** Folders first, then documents, each by name (like the API). */
export function childrenOf(world: MockWorld, folderId: string): FolderChildItem[] {
  const node = world.folders.get(folderId);
  if (!node) return [];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const folders: FolderChildItem[] = node.children
    .filter((c) => c.kind === 'folder')
    .map((c) => ({ ...c, rights: [...ALL_RIGHTS], rowVersion: world.folderVersions.get(c.id) ?? 1 }))
    .sort(byName);
  const docs = [...world.documents.values()]
    .filter((md) => md.doc.folderId === folderId && md.doc.status !== 'trashed')
    .map(toChildItem)
    .sort(byName);
  return [...folders, ...docs];
}

/* ------------------------------------------------------------------ ingest simulation */

const PROFILE_STAGES: Record<'minimal' | 'new_version', StageName[]> = {
  minimal: ['scan', 'register', 'normalize', 'file'],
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
  const profile = input.targetDocumentId ? 'new_version' : 'minimal';
  const now = Date.now();
  const lower = input.upload.filename.toLowerCase();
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
    failWith: lower.includes('eicar') ? 'MALWARE' : null,
    contentType: input.upload.contentType,
    filename: input.upload.filename,
    comment: input.comment ?? null,
  };
  world.jobs.set(job.id, mj);
  return mj;
}

function applyStage(world: MockWorld, mj: MockJob, stage: StageName, submitter: UserSummary) {
  const { job } = mj;
  const at = iso();
  const run = { stage, attempt: 1, status: 'done' as const, startedAt: at, finishedAt: at, error: null };

  if (stage === 'scan' && mj.failWith) {
    const error = {
      stage,
      code: mj.failWith,
      message: mj.failWith === 'MALWARE' ? 'Malware detected (Eicar-Test-Signature)' : 'Processing failed',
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

/** Advances a job to where it should be after `stageMs` per stage. Idempotent. */
export function tickJob(world: MockWorld, mj: MockJob, stageMs: number, submitter: UserSummary, now = Date.now()) {
  const { job } = mj;
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return;
  const due = Math.min(Math.floor((now - mj.createdMs) / Math.max(stageMs, 1)) + (stageMs <= 0 ? job.stages.length : 0), job.stages.length);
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

export function createWorld(tenant: MockTenant, folders: Map<string, MockFolderNode>, sample: boolean): MockWorld {
  const world: MockWorld = {
    tenant,
    folders,
    folderVersions: new Map(),
    documents: new Map(),
    uploads: new Map(),
    jobs: new Map(),
    idempotency: new Map(),
    seq: 0,
  };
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
