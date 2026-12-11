# Phase 2: PIPE interfaces (T2.20 ingest operations, the PIPE side of T2.09)

This document is for the CORE and UI streams and for the integrator. PIPE keeps it current. The Zod source of
truth is `packages/contracts/src/ingest/ingest.ts`; `openapi.json` and `@dms/api-client` are regenerated from
it.

## 1. HTTP endpoints (under `/api/v1`, errors are `application/problem+json`)

| Method + path | Who | Success | Errors / notes |
|---|---|---|---|
| `GET /ingest?submittedBy=&status=&source=&batchId=&limit=&cursor=` | own jobs; `admin.pipeline` for others | 200 `IngestJobPage` `{items, nextCursor}`, newest first | `submittedBy` is `me` (default), `all`, or a user id. `all` or someone else's id without `admin.pipeline` → 403 `FORBIDDEN`. Bad cursor → 400 |
| `GET /ingest/{id}` | submitter or `admin.pipeline` | 200 `IngestJob` | 404 for anyone else and for other tenants |
| `POST /ingest/{id}/retry?fromStage=` | submitter or `admin.pipeline` | **202** `IngestJob` (status `queued`), `Location: /api/v1/ingest/{id}` | **Idempotency-Key required** (CORE's `@Idempotent` store; a replay returns the first 202). 409 `INGEST_NOT_RETRYABLE` when `retryable` is false. 400 when `fromStage` is not in the profile or comes after the failed stage. 404 as for GET |
| `POST /ingest/{id}/cancel` | submitter or `admin.pipeline` | 200 `IngestJob` (status `cancelled`) | Accepted for `queued`, `running`, `review` and `failed`. A second cancel returns 200 with the same job, and writes no second audit row. 409 `INGEST_NOT_CANCELLABLE` for `completed`. 404 as for GET. Idempotency-Key is optional |

### `IngestJob` fields added for "My uploads" (T2.43)

All fields from Phase 1 are kept. These are added:

| Field | Type | Meaning |
|---|---|---|
| `filename` | string | File name of the primary item |
| `failure` | `{code, message, stage, at}` or null | The last error. Set only when `status` is `failed` |
| `retryable` | boolean | Retry would be accepted. The job is `failed`, its last code is in `MANUALLY_RETRYABLE_CODES` (`INTERNAL`, `STAGE_TIMEOUT`) or was marked retryable, and the job has attempts left (10 stage attempts per job, retries included) |
| `cancellable` | boolean | Cancel would be accepted (`queued`, `running`, `review`, `failed`) |
| `completedAt` | datetime or null | When the job became `completed`, `failed` or `cancelled` |

Other fields "My uploads" uses: `status`, `stage`, `documentId`, `createdAt`, `updatedAt`, `errors[]` (history)
and `runs[]` (timeline).

**Malware (demo step 7).** An EICAR upload ends with `status: failed`,
`failure: {code: 'MALWARE', stage: 'scan', message: 'malware detected: <signature>'}`, `retryable: false`
and `documentId: null`. The file is in the quarantine volume (`tenants/<t>/quarantine/<uploadId>`). The UI shows
"Failed: malware detected (quarantined)" and disables Retry. Suggested texts per `failure.code`:

| Code | Text |
|---|---|
| `MALWARE` | Failed: malware detected (quarantined) |
| `UNSUPPORTED_TYPE` | Failed: file type not supported |
| `FILE_TOO_LARGE` | Failed: file too large |
| `SIZE_MISMATCH` / `CHECKSUM_MISMATCH` | Failed: the upload was incomplete |
| `CORRUPT_FILE` | Failed: the file is damaged |
| `TARGET_NOT_FOUND` | Failed: the folder or document is no longer available |
| `DOCUMENT_LOCKED` | Failed: the document is checked out by someone else |
| `QUOTA_EXCEEDED` | Failed: storage quota exceeded |
| `STAGE_TIMEOUT` / `INTERNAL` / `MAX_ATTEMPTS` | Failed: processing error |

### Semantics

- **Retry.**
  - The job goes back to `queued`, at `fromStage`; by default that is the stage that failed. `completedAt` is
    cleared. `errors[]` keeps its history, and stage attempts keep counting.
  - When the job has registered a document, PIPE asks CORE (`CoreIngestPort.requestTransition`) to move it to
    `processing`. CORE allows this from `failed`. For `new_version` jobs it only sets `processingStage`.
  - Re-running earlier stages is safe: `scan` is skipped when the blob is already clean, and `register` is
    idempotent on the job id.
  - Audited as `ingest.retried`, with `{fromStage, failedStage, code, submittedBy}`.
- **Cancel.**
  - The job becomes `cancelled`. A stage that is still running finishes its work, but its results are dropped:
    the orchestrator treats deliveries for terminal jobs as stale.
  - A document registered by a `minimal` job that had not failed yet is moved to `failed`, with reason
    `CANCELLED`, through `requestTransition`.
  - Audited as `ingest.cancelled`, with `{status (previous), stage, submittedBy}`.
  - No outbox event is emitted. `ingest.cancelled` is not in the §3.4 catalogue; it is a candidate for later.

## 2. Port change (CORE to reconcile)

`PipeAccessPort` (`packages/core/src/content/ports.ts`) gains one method:

```ts
/** System permission check (D-16), e.g. `admin.pipeline`. Tenant-scoped. */
hasPermission(principal: Principal, permission: string): Promise<boolean>;
```

- Default adapter (`CorePipeAccessAdapter`): `principal.permissions.includes(permission)`.
- When CORE's authorization v1 (T2.03) exposes its own `hasPermission`, the adapter should delegate to it. That
  covers roles resolved at request time and the 60 s cache.
- The ingest-admin permission is the D-16 `admin.pipeline`, exported as `INGEST_ADMIN_PERMISSION` from
  `@dms/contracts`.

## 3. Error codes (added to `packages/contracts/src/errors.ts`)

- `INGEST_NOT_RETRYABLE` (409)
- `INGEST_NOT_CANCELLABLE` (409)

## 4. Audit actions

- `ingest.retried` (resource `ingest_job`; the actor is the caller)
- `ingest.cancelled` (resource `ingest_job`; the actor is the caller)

## 5. Cross-tenant checks for `pnpm test:isolation` (T2.09)

`tools/isolation/checks/pipe.mjs` exports `async function run(ctx)`, which returns `{name, ok, details}[]`.

`ctx` is the contract between CORE's harness and this module. Every field is optional; a check whose inputs
are missing reports `ok: true` with `details: 'skipped: …'`.

```js
{
  sql: async (text, params, { tenantId } = {}) => rows,  // as dms_api; tenantId → set_config('app.tenant_id')
  platformSql: async (text, params) => rows,             // as dms_platform (BYPASSRLS), for pgboss.* and outbox
  s3: { headObject: async (bucket, key) => boolean },    // optional
  tenants: {
    acme:   { id, origin, host?, headers: { Authorization } | { Cookie, csrf header }, rootFolderId },
    globex: { id, origin, host?, headers, rootFolderId },
  },
  fetch: globalThis.fetch,                               // defaults to the global fetch
  fixturePdf: Buffer,                                    // optional; a small generated PDF by default
}
```

The checks:

1. Every `file_blob.storage_key`, `upload.staging_key` and `rendition` key in each tenant starts with
   `tenants/<tenant id>/`, after the `staging/` or `derived/` prefix where one applies.
2. A presigned upload target (`POST /uploads`) on each host only names that tenant's prefix.
3. The same PDF ingested in acme and globex gives one `file_blob` row per tenant with the same sha256, and two
   different storage keys, each under its own tenant prefix.
4. Every pg-boss job in the `ingest.*` and `upload.*` queues has a `tenantId` in its envelope, and every
   PIPE outbox event (`ingest.*` and `rendition.created`) has `tenant_id` set, matching `payload.tenantId` when
   one is present.
5. acme's upload, ingest-job and document content ids, fetched on the globex host with globex credentials, get
   404 or 401, never 200 or 302. The ingest job ids are also tried with `POST …/retry` and `POST …/cancel`.

The same rules run in-process in `apps/api/src/pipe.int.test.ts`, in the describe block "cross-tenant isolation, PIPE rules (T2.09)" (Testcontainers). T2.20 is covered there too, in "ingest operations (T2.20)".
