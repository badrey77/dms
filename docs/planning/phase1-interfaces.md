# Phase 1 interfaces (CORE stream)

Status: CURRENT as of T1.90 (CORE steps T1.01–T1.09 landed), kept current while Phase 1 is built. PIPE and UI:
read this before integrating. `packages/contracts/openapi.json` stays the contract for HTTP shapes.

## 0. Coordination rules

- **Migration numbers.** CORE uses `0005`–`0009` (0005–0007 used). **PIPE starts at `0010`.** (The runner refuses
  duplicate numbers; renumber at integration if needed, nothing is applied anywhere yet.)
- `document_version.original_blob_sha256` is **`text`, 64 lowercase hex chars** (the port passes hex). CORE
  cannot reference `file_blob` (PIPE's table, created later). **PIPE adds the FK in its migration**:
  `ALTER TABLE document_version ADD CONSTRAINT document_version_blob_fk FOREIGN KEY (tenant_id, original_blob_sha256) REFERENCES file_blob (tenant_id, sha256);`
  (so `file_blob.sha256` should be `text` hex too, or convert).
- Event payload schemas live in `packages/contracts/src/events/`. CORE's are in `repository.ts`; PIPE adds
  its own file (e.g. `content.ts`) and one spread in `registry.ts` `EVENTS`.
- Every mutating route needs `@Audited(...)` (reflection test fails otherwise), see §3.

## 1. HTTP endpoints (under `/api/v1`, errors are `application/problem+json`)

Concurrency: mutable resources return `ETag: W/"<rowVersion>"`; mutations that need it take `If-Match`
(missing → 428 `PRECONDITION_REQUIRED`, stale → 412 `VERSION_CONFLICT`). Lock changes bump `rowVersion` too.
Missing `READ_META` → **404**; any other missing right → **403 `ACL_DENIED`** (the denial is audited).

| Method + path | Right | Success | Errors / notes |
|---|---|---|---|
| `GET /folders/root` | READ_META | 200 Folder (+`rights`, `rowVersion`, ETag) | |
| `GET /folders/{id}` | READ_META | 200 FolderWithAncestors (ancestors carry `rights`) | 404 |
| `GET /folders/{id}/children?cursor&limit` | READ_META | 200 page: folders first, then documents, by name; keyset cursor | Children without READ_META are omitted; `captured`/`processing` documents are visible to their uploader only (Phase 1) |
| `POST /folders {parentId,name}` | CREATE on parent | **201** Folder + Location + ETag | 409 `NAME_CONFLICT`, 422 `VALIDATION_FAILED` |
| `PATCH /folders/{id} {name}` | EDIT_META | 200 Folder + ETag | If-Match; 409 `NAME_CONFLICT` |
| `GET /documents/{id}` | READ_META | 200 Document (+`failureReason`, `rowVersion`, `lock`; ETag) | |
| `PATCH /documents/{id} {name}` | EDIT_META | 200 Document + ETag | If-Match; 409 `INVALID_TRANSITION` when metadata is frozen. Document names need not be unique in a folder |
| `POST /documents/{id}/checkout` | EDIT_CONTENT | 200 Lock (idempotent for the holder; TTL 7 days) | 409 `DOCUMENT_LOCKED` with `lock` when held by someone else; 409 `INVALID_TRANSITION` when the status forbids new versions |
| `DELETE /documents/{id}/checkout?force=true` | holder; others need `force=true` + MANAGE_ACL | **204** (no lock → no-op 204) | 409 `DOCUMENT_LOCKED` for a non-holder without `force`; 403 `ACL_DENIED` for `force` without MANAGE_ACL. Forced release audited `document.lock_forced` |
| `POST /documents/{id}/checkin {uploadId?,comment?}` | lock holder | **202** `{ingestJobId,location}` + `Location: /api/v1/ingest/{jobId}` (with uploadId); **200** Document + ETag (without uploadId: lock released, no version) | **Idempotency-Key required** + If-Match; 409 when not the holder; 501 `NOT_IMPLEMENTED` while `INGEST_SUBMISSION_PORT` is unbound |
| `GET /documents/{id}/versions?cursor&limit` | READ_META | 200 page, newest first (DocumentVersion has `sizeBytes`) | |
| `GET /documents/{id}/versions/{n}` | READ_META | 200 DocumentVersion | 404 |
| `GET /documents/{id}/activity?cursor&limit` | READ_META | 200 page, newest first: `{action, actor{id,displayName}, occurredAt, versionNo, details}` | Lifecycle bookkeeping hidden (§6) |
| `POST /auth/logout` | session | unchanged | now audited `auth.logout` |

Idempotency-Key (`@Idempotent`): stored per (principal, method, route, key) for 24 h. A replay returns the stored
status, body, Location and ETag with `Idempotent-Replayed: true`; the same key with another request → 422
`IDEMPOTENCY_KEY_REUSED`; a duplicate while the first is still running → 409 `CONFLICT`.

## 2. Contract changes (`packages/contracts`)

- `rights.ts`: `RIGHT_NAMES` (13 wire names), `RightSchema`, `RightsSchema` (moved out of `phase1/`).
- `Folder`, `FolderWithAncestors`: + `rights: Right[]`, `rowVersion`. `FolderChild`: + `rights` (required) and, for
  documents, `status, processingStage, failureReason, lock, legalHold, currentVersionNo, mime, pageCount, sizeBytes`.
- `Document`: + `failureReason`, `rowVersion`. `DocumentVersion`: + `sizeBytes`.
- `CheckinResultSchema` = `CheckinAccepted | Document`; `CancelCheckoutQuerySchema` (`force`); `VersionsQuerySchema`.
- `openapi.json` and `@dms/api-client` regenerated (the client's mock data gained `rights`/`rowVersion`).

## 3. Server-side building blocks (`@dms/core`, `apps/api`)

- **`@Audited(action, {by?})`** (`apps/api/src/http/audited.ts`): mandatory on every mutating route (reflection test
  `audited.test.ts`). `by: 'service'` (default): the service writes the audit row in its transaction.
  `by: 'interceptor'`: `AuditInterceptor` writes it after success (routes without a DB transaction).
- **`@Idempotent({required})`** + `IdempotencyInterceptor` (`apps/api/src/http/idempotency.ts`), backed by
  `IdempotencyService.begin/complete/abandon` (`packages/core/src/platform`).
- **Registering controllers**: add them to `API_CONTROLLERS` (`apps/api/src/app.module.ts`); extra modules
  (for example PIPE's) go through `createApp({ imports })`.
- **`AuditService`** (`core/audit`): `record(trx, AuditInput)`, `recordStandalone(input)`, `recordDenied(input)`,
  `recordView({documentId, versionNo, details})` (one `document.viewed` per user, document and version per 30 min;
  any other action on the document restarts the window). `audit_event` is insert-only (UPDATE/DELETE revoked + trigger).
- **`OutboxService.emit(trx, EventDef, {aggregateId, payload, documentId?, actor?})`**: validates against the event
  registry and inserts into `outbox_event` in the caller's transaction (tenant from `app_current_tenant()`, so it
  works in queue workers). Low level: `OutboxWriter` in `@dms/events`.
- **`DocumentAccessService`**, the only single-document loader (PIPE's content routes use it):
  `load(documentId, required, opts)` / `loadIn(trx, …)` → `DocumentAccess {document, version, lock, mask, rights}`.
  `required` is a mask, a wire name or wire names; `opts.version` is a number, `'current'` (default) or `'none'`;
  plus `forUpdate`, `ignoreLock`. `recordView(access, details)` (deduplicated; returns whether a row was written)
  and `recordDownload(access, details)`.
- **`AuthorizationService`** (`core/iam`): `principalSetOf`, `masksForAcls`, `maskForAcl`,
  `readableAclIds(trx, ps, required)`, `aclFilter(column, ids)` for list queries. Pure evaluation lives in
  `@dms/domain/acl` (`effectiveMask`, `applyDocumentOverlays`, `decide`); rights in `@dms/domain/rights`.
- **`DocumentLifecycleService.transition(trx, id, to, {stage, reason, actor, details})`**: D-10 table
  (`@dms/domain/lifecycle`); writes the audit row and lifecycle event in the same transaction; otherwise
  409 `INVALID_TRANSITION`.
- **Lint rule** (root `eslint.config.mjs`): `no-restricted-syntax` forbids `selectFrom/insertInto/updateTable/deleteFrom`
  on `folder`, `document`, `document_version`, `document_lock` outside `packages/core/src/repository/**` (tests excepted).

## 4. Ports between CORE and PIPE

- **`CoreIngestPort`** (`CORE_INGEST_PORT`, bound to `CoreIngestService`, exported by `CoreModule`). Every method
  runs in the stage's tenant transaction and is idempotent on `ingestJobId` (advisory xact lock + unique
  `document.ingest_job_id`):
  - `registerFromIngest(trx, {ingestJobId, submittedBy, target, original, comment?, profile})` →
    `{documentId, versionId, versionNo, created}`. Folder target: new document `captured`, v1 (CREATE on the folder). Document target (check-in): version n+1, lock released,
    `document.checked_in` audit, document status unchanged.
  - `fileFromIngest(trx, {ingestJobId, documentId})`: `processing → filed → active` (no-op for `new_version` jobs).
  - `requestTransition(trx, {ingestJobId, documentId, to: 'processing'|'failed', stage?, reason?})`. For a
    `new_version` job, `failed` keeps the document status and audits `document.version_processing_failed`.
  - **New, optional** `recordPageCount(trx, {documentId, versionId, pageCount})`: one-time fill of
    `document_version.page_count` (the only UPDATE the version guard trigger allows).
- **`IngestSubmissionPort`** (`INGEST_SUBMISSION_PORT`; **PIPE implements it** and provides it from a `@Global()`
  module): `submitCheckin(trx, {documentId, uploadId, comment, submittedBy, idempotencyKey}) → {ingestJobId}`.
  Runs in CORE's transaction; PIPE validates the upload (owner, `uploaded`) and enqueues the first stage.

## 5. Events (`packages/contracts/src/events/repository.ts`, all `version: 1`)

`folder.created`, `folder.renamed`, `document.captured`, `document.version_created`, `document.renamed`,
`document.locked`, `document.unlocked` (`reason: cancelled|forced|checked_in`), and the lifecycle family (payload
`{documentId, from, to, stage, reason, rowVersion}`): `document.processing_started`, `.review_required`,
`.processing_failed`, `.filed`, `.activated`, `.record_declared`, `.disposition_due`, `.disposition_rejected`,
`.disposed`, `.trashed`, `.restored`. No relay or consumer in Phase 1 (rows accumulate in `outbox_event`).

## 6. Audit actions

`folder.created`, `folder.renamed`, `folder.access_denied`, `document.created`, `document.renamed`,
`document.checked_out`, `document.checkout_cancelled`, `document.lock_forced`, `document.checkin_started`,
`document.checked_in`, `document.viewed`, `document.downloaded`, `document.access_denied`,
`document.status_changed`, `document.processing_started`, `document.filed`, `document.activated`,
`document.version_processing_failed`, `auth.logout`.
Hidden from `GET /documents/{id}/activity`: `document.processing_started`, `document.filed`,
`document.activated`, `document.checkin_started`.

## 7. Schema (migrations 0005–0007) and error codes

`audit_event` (monthly partitions 2026-01..2028-12 + default), `outbox_event`, `idempotency_key`, `doc_status`
enum, `document`, `document_version` (guard trigger), `document_lock`. All tenant-owned with FORCED RLS,
`unique(tenant_id, id)` and composite FKs.
Error codes: `ACL_DENIED`, `NOT_FOUND`, `NAME_CONFLICT`, `DOCUMENT_LOCKED`, `INVALID_TRANSITION`,
`VERSION_CONFLICT`, `PRECONDITION_REQUIRED`, `VALIDATION_FAILED`, `IDEMPOTENCY_KEY_REUSED`, `CONFLICT`,
`NOT_IMPLEMENTED`.

## 8. Known gaps (CORE, Phase 1)

- No list-request audit (D-11 "one event per list") yet; no D-28 ACL cache (masks computed per request).
- Audit partitions are created up to 2028-12 (+ default); the partition-maintenance job comes later.
- Check-in with a file answers 501 until PIPE binds `INGEST_SUBMISSION_PORT`; PIPE adds the `file_blob` FK.
- Capture-stage visibility is uploader-only; review and admin roles arrive with the Phase 2 ACLs.

## 9. UI assumptions (UI stream)

The web app (T1.40–T1.47) was built against `packages/contracts/openapi.json` as of Phase 0, the PIPE DTOs in
`packages/contracts/src/{content,ingest}`, and MSW mocks (`packages/api-client/src/mocks/phase1.ts`, `world.ts`).
Where the contract did not say yet, the UI assumes what follows. Hand-written client wrappers are in
`packages/api-client/src/phase1/` (`types.ts`, `api.ts`); they go away as soon as the generated client covers the
same routes.

### Lists and concurrency (CORE)

- **Children rows (D-16)** carry `rights` and `rowVersion` on every row, and on documents `status`,
  `processingStage`, `failureReason`, `lock`, `legalHold`, `currentVersionNo`, `mime`, `pageCount` and
  `sizeBytes` (`FolderChildItem`). These names now match CORE's §2. All fields are optional in the UI: when one is
  missing, the UI shows no badge for it and does not crash. No `status` is read as active.
- **ETag = `W/"<rowVersion>"`** (`etagOf`). F2 rename sends `If-Match` built from the list row's `rowVersion`.
  Without one, the UI reads the ETag from `GET /folders/{id}` or `GET /documents/{id}` when the dialog opens.
  The viewer uses the `ETag` header of `GET /documents/{id}` (read by `getDocumentWithEtag`) for rename and
  check-in.
- **412 `VERSION_CONFLICT`** opens the alert dialog "This item changed, reload?". 428 is a programming error and
  is shown as a generic problem message.
- **`Document`** gains `rowVersion` and `failureReason` (`Phase1Document`). `failureReason` appears in the browse
  details panel.
- **Rights in the UI.** Rename is offered when the row's `rights` include `editMeta`, or when `rights` is
  absent. "New folder" and "Upload" are not gated on rights in Phase 1: the server's 403 `ACL_DENIED` shows up as
  an error message.

### Check-out / check-in (CORE)

- `POST /documents/{id}/checkout` returns 200 with the lock. When someone else holds it, it returns 409
  `DOCUMENT_LOCKED`; the UI shows an error toast and refetches the document, which then shows "Checked out by
  {name}".
- If another user holds the lock, the viewer disables Check out and hides Check in. The reason is visible and
  linked through `aria-describedby`. Rename stays available (D-22: metadata edits are not blocked by a lock).
- `DELETE /documents/{id}/checkout` returns 204. The UI never sends `force`: forced release is an admin action
  that comes later.
- `POST /documents/{id}/checkin` takes `Idempotency-Key` (one per dialog submission) and `If-Match`:
  - with `uploadId`, it returns 202 `{ingestJobId, location}`; the UI polls `GET /ingest/{jobId}` and shows
    "Processing new version…" until the job completes;
  - without `uploadId`, it returns 200 with the document, unlocked.

### Versions and activity (CORE)

- `GET /documents/{id}/versions` lists newest first. Viewing an older version uses `?v=<n>` in the UI URL and
  `?version=<n>` on page and content URLs.
- Activity items are `{action, actor, occurredAt, versionNo, details}`, newest first. The UI labels these actions:
  `document.created`, `document.viewed`, `document.checked_out`, `document.checked_in`,
  `document.checkout_cancelled`, `document.renamed`, `document.downloaded`, `document.lock_forced` and
  `document.version_processing_failed`. Any other action is shown with the last part of its name, made readable. The UI reads `details.comment` (check-in)
  and `details.to` (rename, the new name).

### Uploads, ingest, content (PIPE; DTOs from `packages/contracts/src/{ingest,content}`, not in `openapi.json` yet)

- `POST /uploads` (Idempotency-Key) returns a `single` or `multipart` target with presigned URLs. The browser
  `PUT`s the bytes directly to storage over XHR, which reports progress; that request carries no cookies and no
  CSRF header. For multipart, `POST /uploads/{id}/complete` takes `{parts: [{partNumber, etag}]}`, so **the
  bucket CORS must expose the `ETag` response header**.
- `POST /ingest {uploadId, targetFolderId}` (Idempotency-Key) returns the `IngestJob`. The UI polls
  `GET /ingest/{id}` every 1.5 s until `completed`/`failed`/`cancelled`. `errors[].code` is mapped to text:
  `MALWARE` → "Failed: malware detected", plus every other `IngestErrorCode` (`UNSUPPORTED_TYPE`,
  `FILE_TOO_LARGE`, `CORRUPT_FILE`, `STAGE_TIMEOUT`…). An unknown code falls back to the error's `message`.
- New rows are visible to their uploader while `captured`/`processing` (CORE §1). The folder list polls while any
  row is processing.
- `GET /documents/{id}/pages/{n}?size=thumb|view|zoom&version=` returns an image; any image type works because
  the UI uses `<img>`.
- `GET /documents/{id}/thumbnail` may return 404 until the document is active; the UI shows an icon instead.
- `GET /documents/{id}/content?version=&disposition=attachment` downloads the original.
- `/__mock-s3/{id}` exists only in the mocks (the presigned-URL stand-in).

### Not used yet

- The preferences endpoint: grid columns are kept in `localStorage` (`dms.browse.columns`).
- Text view and pdf.js: the viewer shows server-rendered page images only.
