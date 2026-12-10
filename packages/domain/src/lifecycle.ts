/**
 * Document lifecycle (CONC §3 + D-10). `document.status` changes only through
 * `DocumentLifecycleService.transition`, which validates against {@link TRANSITIONS}.
 */
export const DOCUMENT_STATUSES = [
  'captured',
  'processing',
  'review',
  'filed',
  'in_workflow',
  'active',
  'retained',
  'disposition_pending',
  'disposed',
  'failed',
  'trashed',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface TransitionRule {
  from: DocumentStatus;
  to: DocumentStatus;
  /** Outbox event emitted by the lifecycle service; null when another context emits it (workflow). */
  event: string | null;
}

const T = (from: DocumentStatus, to: DocumentStatus, event: string | null): TransitionRule => ({ from, to, event });

/** Statuses a document can be trashed from (CONC §3), and restored back to. */
export const TRASHABLE: readonly DocumentStatus[] = ['captured', 'review', 'filed', 'active', 'failed'];

/**
 * The transition table. Amendments (D-10): `captured` is set by register and the first later stage moves it to
 * `processing`; `filed → active` happens in the same tx when no workflow starts; `active → disposition_pending`
 * exists for the retention sweep. Addition: `captured → failed` (the pipeline can fail before the first
 * post-register stage started), `captured → filed` is NOT allowed (filing goes through processing).
 */
export const TRANSITIONS: readonly TransitionRule[] = [
  T('captured', 'processing', 'document.processing_started'),
  T('captured', 'failed', 'document.processing_failed'),
  T('processing', 'review', 'document.review_required'),
  T('processing', 'failed', 'document.processing_failed'),
  T('failed', 'processing', 'document.processing_started'),
  T('review', 'processing', 'document.processing_started'),
  T('processing', 'filed', 'document.filed'),
  T('review', 'filed', 'document.filed'),
  T('filed', 'in_workflow', null),
  T('filed', 'active', 'document.activated'),
  T('active', 'in_workflow', null),
  T('in_workflow', 'active', 'document.activated'),
  T('in_workflow', 'filed', null),
  T('active', 'retained', 'document.record_declared'),
  T('active', 'disposition_pending', 'document.disposition_due'),
  T('retained', 'disposition_pending', 'document.disposition_due'),
  T('disposition_pending', 'retained', 'document.disposition_rejected'),
  T('disposition_pending', 'disposed', 'document.disposed'),
  ...TRASHABLE.map((s) => T(s, 'trashed', 'document.trashed')),
  ...TRASHABLE.map((s) => T('trashed', s, 'document.restored')),
];

const INDEX = new Map(TRANSITIONS.map((t) => [`${t.from}>${t.to}`, t]));

export function findTransition(from: DocumentStatus, to: DocumentStatus): TransitionRule | undefined {
  return INDEX.get(`${from}>${to}`);
}

export function canTransition(from: DocumentStatus, to: DocumentStatus): boolean {
  return INDEX.has(`${from}>${to}`);
}

export function nextStatuses(from: DocumentStatus): DocumentStatus[] {
  return TRANSITIONS.filter((t) => t.from === from).map((t) => t.to);
}

export class InvalidTransitionError extends Error {
  override name = 'InvalidTransitionError';
  constructor(
    readonly from: DocumentStatus,
    readonly to: DocumentStatus,
  ) {
    super(`Invalid lifecycle transition ${from} → ${to}`);
  }
}

/** Returns the rule or throws {@link InvalidTransitionError}. */
export function assertTransition(from: DocumentStatus, to: DocumentStatus): TransitionRule {
  const t = findTransition(from, to);
  if (!t) throw new InvalidTransitionError(from, to);
  return t;
}

/** Terminal: no way out (disposed). */
export function isTerminal(status: DocumentStatus): boolean {
  return nextStatuses(status).length === 0;
}

/** Pipeline statuses: the document is still being captured (visible only to its uploader, D-16 overlay). */
export const IN_CAPTURE: readonly DocumentStatus[] = ['captured', 'processing', 'review'];

export function isInCapture(status: DocumentStatus): boolean {
  return IN_CAPTURE.includes(status);
}

/** New versions (check-in) are allowed in these statuses (CONC §3 edit rules). */
export function canAddVersion(status: DocumentStatus): boolean {
  return status === 'filed' || status === 'active' || status === 'in_workflow';
}

/** Metadata edits (rename, fields) are allowed in these statuses. */
export function canEditMetadata(status: DocumentStatus): boolean {
  return (
    status === 'review' ||
    status === 'filed' ||
    status === 'active' ||
    status === 'in_workflow' ||
    status === 'captured' ||
    status === 'processing' ||
    status === 'failed'
  );
}

/** Records are content-frozen from `retained` on. */
export function isContentFrozen(status: DocumentStatus): boolean {
  return status === 'retained' || status === 'disposition_pending' || status === 'disposed';
}
