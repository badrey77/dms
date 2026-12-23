import { z } from 'zod';

/**
 * Stable error codes (CONC §4). The `code` of a problem+json body is the contract; titles may be reworded.
 * Add codes here, never rename one.
 */
export const ERROR_CODES = {
  // generic
  VALIDATION_FAILED: { status: 400, title: 'The request is invalid' },
  UNAUTHENTICATED: { status: 401, title: 'Authentication required' },
  CSRF_TOKEN_INVALID: { status: 403, title: 'Missing or invalid CSRF token' },
  FORBIDDEN: { status: 403, title: 'Not allowed' },
  ACCOUNT_DISABLED: { status: 403, title: 'Your account is disabled' },
  ACL_DENIED: { status: 403, title: 'Not allowed by the access control list' },
  NOT_FOUND: { status: 404, title: 'Not found' },
  METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed' },
  CONFLICT: { status: 409, title: 'Conflict' },
  VERSION_CONFLICT: { status: 412, title: 'The resource changed (ETag mismatch)' },
  PRECONDITION_REQUIRED: { status: 428, title: 'If-Match header required' },
  PAYLOAD_TOO_LARGE: { status: 413, title: 'Payload too large' },
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, title: 'Idempotency-Key header required' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, title: 'Idempotency-Key reused with a different request' },
  RATE_LIMITED: { status: 429, title: 'Too many requests' },
  INTERNAL: { status: 500, title: 'Internal error' },
  NOT_IMPLEMENTED: { status: 501, title: 'Not implemented yet' },
  SERVICE_UNAVAILABLE: { status: 503, title: 'Service unavailable' },
  // tenancy (D-35, D-38)
  TENANT_NOT_FOUND: { status: 404, title: 'Workspace not found' },
  TENANT_SUSPENDED: { status: 403, title: 'Workspace suspended' },
  QUOTA_EXCEEDED: { status: 422, title: 'Quota exceeded' },
  // repository (Phase 1+)
  DOCUMENT_LOCKED: { status: 409, title: 'Document is checked out' },
  INVALID_TRANSITION: { status: 409, title: 'Invalid lifecycle transition' },
  LEGAL_HOLD_ACTIVE: { status: 409, title: 'A legal hold is active' },
  // Phase 14: a declared record's content and metadata are frozen.
  RECORD_FROZEN: { status: 409, title: 'Record: content frozen' },
  // Phase 15: a disposed document's content is destroyed (410 on content reads and mutations); typed confirmation of an approval.
  DISPOSED: { status: 410, title: 'Disposed: the content was destroyed' },
  CONFIRMATION_MISMATCH: { status: 422, title: 'The confirmation does not match' },
  RECORD_RULE_FAILED: { status: 422, title: 'A records rule is not satisfied' },
  NAME_CONFLICT: { status: 409, title: 'An item with this name already exists' },
  REDACTION_PENDING: { status: 409, title: 'Redaction pending' },
  // Phase 11: one redaction run at a time per version.
  REDACTION_IN_PROGRESS: { status: 409, title: 'A redaction of this version is already running' },
  NO_PENDING_REDACTIONS: { status: 422, title: 'This version has no pending redaction marks' },
  REDACTION_TOO_LARGE: { status: 422, title: 'This version has too many pages to redact' },
  // Phase 2
  FOLDER_NOT_EMPTY: { status: 409, title: 'The folder is not empty' },
  INVALID_MOVE: { status: 409, title: 'The item cannot be moved there' },
  PERMISSION_REQUIRED: { status: 403, title: 'A system permission is required' },
  // Phase 4: per-field errors in `errors[]` ({path: 'values.<key>', field: '<key>', code, message}).
  METADATA_INVALID: { status: 422, title: 'Some metadata values are invalid' },
  // Phase 5: `SEARCH_QUERY_INVALID` carries `errors[0].path = 'q'` and the character offset in `detail`.
  SEARCH_QUERY_INVALID: { status: 400, title: 'The search query is invalid' },
  EMAIL_TAKEN: { status: 409, title: 'A user with this email already exists' },
  EXTERNAL_IDP_MANAGED: { status: 422, title: 'Users of this workspace are managed by its identity provider' },
  // Phase 6: annotations are written on the current version only; applied redactions are immutable (INVALID_TRANSITION).
  VERSION_NOT_CURRENT: { status: 409, title: 'Only the current version can be changed' },
  // Phase 7: platform API (operators) and tenant administration.
  PLATFORM_FORBIDDEN: { status: 403, title: 'Platform operator role required' },
  IDP_UNREACHABLE: { status: 422, title: 'The identity provider could not be reached or is misconfigured' },
  SUPPORT_ACCESS_READ_ONLY: { status: 403, title: 'Support access is read-only' },
  // content and capture (PIPE, Phase 1+)
  UPLOAD_EXPIRED: { status: 410, title: 'The upload expired' },
  UPLOAD_NOT_COMPLETE: { status: 409, title: 'The upload is not complete' },
  UPLOAD_SIZE_MISMATCH: { status: 422, title: 'The uploaded size differs from the declared size' },
  UPLOAD_ALREADY_CONSUMED: { status: 409, title: 'The upload was already used' },
  FILE_TOO_LARGE: { status: 413, title: 'File too large' },
  INGEST_NOT_RETRYABLE: { status: 409, title: 'This ingest job cannot be retried' },
  INGEST_NOT_CANCELLABLE: { status: 409, title: 'This ingest job cannot be cancelled' },
  // Phase 9: review queue (D-20).
  REVIEW_CLAIMED: { status: 409, title: 'The review item is claimed by someone else' },
  REVIEW_NOT_CLAIMED: { status: 409, title: 'Claim the review item first (the claim may have expired)' },
  REVIEW_CLOSED: { status: 409, title: 'The review item is already resolved or rejected' },
  // Phase 12: workflow approvals (D-24). Invalid definitions are 400 VALIDATION_FAILED with `errors[]` ({path, message}).
  TASK_CLAIMED: { status: 409, title: 'The task is claimed by someone else' },
  TASK_CLOSED: { status: 409, title: 'The task is already completed or cancelled' },
  TASK_NOT_ELIGIBLE: { status: 403, title: 'You are not an assignee of this task' },
  COMMENT_REQUIRED: { status: 422, title: 'A comment is required for this outcome' },
  WORKFLOW_RUNNING: { status: 409, title: 'A workflow is already running on this document' },
  WORKFLOW_NOT_STARTABLE: { status: 422, title: 'A workflow cannot be started on this document now' },
  WORKFLOW_DEFINITION_DISABLED: { status: 422, title: 'The workflow definition is disabled' },
  WORKFLOW_ASSIGNEE_UNRESOLVED: { status: 422, title: 'The workflow assignee could not be resolved' },
  // Phase 13: SLAs, delegation, connector hook.
  DELEGATE_NOT_ELIGIBLE: { status: 422, title: 'The task cannot be delegated to this user' },
  WORKFLOW_NOT_AWAITING: { status: 409, title: 'The workflow is not waiting for an external reply' },
} as const satisfies Record<string, { status: number; title: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;
export const ErrorCodeSchema = z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]);

/** Problem `type` URI for a code, e.g. `urn:dms:problem:tenant-not-found`. */
export function problemType(code: ErrorCode): string {
  return `urn:dms:problem:${code.toLowerCase().replaceAll('_', '-')}`;
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** RFC 9457 problem details, with our stable `code` and optional field errors. */
export const ProblemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    code: z.string(),
    detail: z.string().optional(),
    /** `QUOTA_EXCEEDED`: which limit was hit (D-38). */
    limit: z
      .object({ metric: z.string(), limit: z.number().nullable(), used: z.number(), requested: z.number().optional() })
      .optional(),
    instance: z.string().optional(),
    errors: z
      .array(
        z.object({
          path: z.string(),
          message: z.string(),
          code: z.string().optional(),
          /** Metadata field key (422 `METADATA_INVALID`). */
          field: z.string().optional(),
        }),
      )
      .optional(),
  })
  .meta({ id: 'Problem' });
export type Problem = z.infer<typeof ProblemSchema>;

export function problem(
  code: ErrorCode,
  extra: Partial<Omit<Problem, 'code' | 'type' | 'status'>> = {},
): Problem {
  const def = ERROR_CODES[code];
  return { type: problemType(code), title: def.title, status: def.status, code, ...extra };
}
