# Phase 1 interfaces (PIPE stream)

Status: CURRENT as of the end of PIPE T1.20–T1.28 on branch `worktree-agent-a1705ffdc8262f619`. This file is the PIPE
half of `phase1-interfaces.md`, which lives on the CORE branch. At integration, append it there as
"PIPE interfaces" and "PIPE assumptions about CORE". `packages/contracts/openapi.json` is still the contract for
HTTP shapes.

## 1. HTTP endpoints (under `/api/v1`)

| Method + path | Right | Success | Errors / notes |
|---|---|---|---|
| `POST /uploads {filename,size,contentType,sha256?}` | authenticated | **201** `{id,status,expiresAt,target}`. `target.kind` is `single` (one presigned PUT, up to 64 MiB) or `multipart` (16 MiB part URLs) | **Idempotency-Key required**. A replay with the same body returns fresh URLs; another body gives 422 `IDEMPOTENCY_KEY_REUSED`. 413 `FILE_TOO_LARGE` above `tenant_quota.max_file_bytes` |
| `POST /uploads/{id}/complete {parts?}` | creator | 200 Upload (`uploaded`) | 409 `UPLOAD_NOT_COMPLETE` / `UPLOAD_ALREADY_CONSUMED`, 410 `UPLOAD_EXPIRED`, 422 `UPLOAD_SIZE_MISMATCH` (checked with HEAD) |
| `GET /uploads/{id}` | creator | 200 Upload | 404 for anyone else |
| `POST /ingest` (JSON `{uploadIds:[1],targetFolderId \| targetDocumentId,comment?,profile?}`) | CREATE on the folder / EDIT_CONTENT + lock on the document | **202** IngestJob + `Location: /api/v1/ingest/{id}` | **Idempotency-Key required**; a replay returns the same job. 409 `UPLOAD_ALREADY_CONSUMED` / `UPLOAD_NOT_COMPLETE`, 410 `UPLOAD_EXPIRED`. Phase 1 takes exactly one upload per job |
| `POST /ingest` (multipart: `file` under 20 MB, `targetFolderId`, `comment?`) | CREATE on the folder | 202, as above | Stores a `direct` upload and the job in one transaction |
| `GET /ingest/{id}` | submitter | 200 IngestJob (`runs[]`, `errors[]`, `documentId`, `versionNo`) | 404 for anyone else (admins come in Phase 2) |
| `GET /ingest?status&source&limit&cursor` | own jobs | 200 page, newest first | `submittedBy` other than me → 403 |
| `GET /documents/{id}/pages/{n}?size=thumb\|view\|zoom&version=` | READ_CONTENT | 200 `image/webp`, strong `ETag` = sha256, `Cache-Control: private, max-age=300`; 304 on `If-None-Match` | 404 past the last page; 503 while there are no pages yet. Pages 1–50 (view and thumb) are made in `normalize`; anything else is rendered on first request (single-flight) and recorded |
| `GET /documents/{id}/thumbnail?version=` | READ_CONTENT | 200 WebP of page 1 (256 px) | Not audited as a view |
| `GET /documents/{id}/content?disposition=inline\|attachment&version=` | inline → READ_CONTENT, attachment → DOWNLOAD | **302** to a 60 s presigned URL (`Cache-Control: no-store`, RFC 6266 filename) | Audited through `recordView` / `recordDownload` |
| `GET /documents/{id}/renditions?version=` | READ_CONTENT | 200 `{items:[{id,versionNo,kind,pageNo,contentType,size,createdAt}]}` | |
| `GET /documents/{id}/pages/{n}/text` | READ_CONTENT | **501** until OCR (B3) | |

## 2. Pipeline (T1.23–T1.26)

- **Queues.** There is one queue per stage, `ingest.<stage>`, plus the dead-letter queue `ingest.dlq` and `upload.expire`. The `upload.expire` queue is fanned out per tenant by the cron `cron.upload-expire` every 15 minutes. Retry limits and expiry are set per stage in `core/src/pipeline/queues.ts`.
- **Orchestrator.** A stage runs in three steps:
  1. A short transaction locks the job, drops stale or duplicate deliveries, enforces the job-wide cap of 10 attempts, closes any abandoned `running` attempt as `STAGE_TIMEOUT`, and opens a stage run.
  2. The handler runs outside any transaction.
  3. One "advance" transaction commits everything together: the stage's own writes, the stage run, the job update, and the next stage's enqueue (pg-boss `send` with `tx`).

  Failure handling:
  - A permanent error fails the job straight away.
  - A retryable error is retried by the queue, and the last allowed attempt fails the job.
  - A job that reaches the DLQ is failed too.

  Failing a job does four things: it appends to `errors[]`, calls `requestTransition(failed)`, audits `ingest.failed` and emits `ingest.failed`.
- **Profiles.** `minimal` (folder targets) runs scan → register → normalize → file. `new_version` (document targets and check-in) runs scan → register → normalize → cleanup (skipped) → ocr (skipped) → file.
- **`scan`.** One streaming pass over the staging object does three things at once:
  - computes sha256 and size;
  - keeps the 64 KiB head for magic-byte sniffing: the allowlist is PDF, TIFF, JPEG and PNG, and PNG/JPEG headers are checked for pixel bombs;
  - feeds ClamAV `zINSTREAM`.

  What happens next depends on the result:
  - **Malware:** the file is copied to the quarantine volume, staging is deleted, the upload is marked `consumed`, `ingest.malware_detected` is audited, and the job fails with `MALWARE`.
  - **Clean:** the file is copied server-side into the primary CAS key `tenants/<t>/sha256/ab/cd/<sha>`, `file_blob` is written (on conflict do nothing), the upload is marked `consumed`, and staging is deleted after commit.
  - **Already scanned:** the stage is skipped when the blob is already `clean` under the same signature DB.
- **`register` / `file`.** These go through `CoreIngestPort` inside the advance transaction.
- **`normalize`.**
  1. Calls the sidecar's `/inspect`, then writes the `page` rows and calls `recordPageCount`.
  2. Renders `view` and `thumb` for pages 1..min(50, n) through `/render`.
  3. For images only, calls `/to-pdf` to make a `normalized_pdf`.
  4. Inserts renditions with insert-if-absent and emits `rendition.created`.
- **Worker.** In `apps/worker`, `PipelineJobs` uses `JobRegistry.tenantManaged`, a tenant queue that has no wrapping transaction. `main.ts` passes the same pg-boss instance to `WorkerModule` and `PipeModule`.

## 3. Events (`packages/contracts/src/events/pipeline.ts`, version 1, one spread in `registry.ts`)

| Event | Payload |
|---|---|
| `ingest.completed` | `{jobId, profile, documentId, versionId, versionNo}` |
| `ingest.failed` | `{jobId, profile, stage, code, documentId}` |
| `rendition.created` | `{versionId, kind, pageNos}` (aggregate `document_version`) |

## 4. Schema (migrations 0010–0012)

- `0010_content.sql` covers:
  - `volume` (a platform table, read through the `volume_info` view) and `tenant_volume`;
  - `file_blob`, with primary key `(tenant_id, sha256)`, `sha256 text` holding 64 lowercase hex characters;
  - `upload`, `page` and `rendition`;
  - the `tenant_upload_limits` view.
- `0011_ingest.sql` covers `ingest_batch`, `ingest_job`, `ingest_item` and `ingest_stage_run`.
- `0012_pipe_core_fks.sql` adds FKs to CORE tables only when those tables exist. These include `document_version_blob_fk` (`document_version.original_blob_sha256` → `file_blob`) and the `page`/`rendition`/`ingest_job` → `document_version`/`document` FKs. Because CORE's 0005–0007 run first, a merged database gets all of them.
- Every tenant table has FORCED RLS, `unique(tenant_id, id)` and composite FKs. The RLS coverage test passes.

## 5. PIPE assumptions about CORE (integration checklist)

1. **Ports.** PIPE depends on three narrow ports. Each is bound to an `Unwired*` placeholder (501) in `PipeModule.forRoot`, and integration passes adapters: `PipeModule.forRoot({ env, access, audit, events })`.
   - `PIPE_ACCESS_PORT` maps to `DocumentAccessService` and `FolderAccess`:
     - `assertCanCreateInFolder(trx, userId, folderId)`: CREATE on the folder (404 without READ_META, 403 `ACL_DENIED`).
     - `assertCanAddVersion(trx, userId, documentId)`: EDIT_CONTENT plus the user holding the lock.
     - `loadVersion(trx, userId, documentId, 'readContent'|'download', versionNo?)` → `ContentVersionRef`. This maps to `loadIn(trx, id, right, {version})`, and the adapter keeps the `DocumentAccess` in `ref.access`.
     - `recordView(trx, ref, details)` / `recordDownload(trx, ref, details)` map to `DocumentAccessService.recordView/recordDownload(ref.access, details)`.
   - `PIPE_AUDIT_PORT.record(trx, entry)` maps to `AuditService.record(trx, …)`. PIPE's actions are `upload.created`, `upload.completed`, `ingest.created`, `ingest.failed` and `ingest.malware_detected`.
   - `PIPE_EVENTS_PORT.emit(trx, envelope)` maps to `OutboxService.emit`. The adapter can re-emit by definition (`IngestCompleted`, `IngestFailed`, `RenditionCreated`) or write the envelope through `OutboxWriter`.
2. **`CoreIngestPort`.** PIPE uses all four methods, including `recordPageCount`. It relies on them being idempotent on `ingestJobId`. It calls `requestTransition(processing)` when the first stage after register starts (minimal profile only), and `requestTransition(failed)` for every profile when a job fails.
3. **`IngestSubmissionPort`.** PIPE implements it as `IngestSubmissionAdapter`, provided by the global `PipeModule`.
   - It creates a `new_version` job with `source='checkin'` in CORE's transaction.
   - It trusts CORE's rights and lock check (`rightsChecked`).
   - It checks the upload: creator, `uploaded`, not expired, not used.
   - Its idempotency key is namespaced as `checkin:<documentId>:<key>`.
4. **Routes and decorators.** The three mutating PIPE routes (`POST /uploads`, `POST /uploads/{id}/complete`, `POST /ingest`) write their audit rows in the service, so they need `@Audited('<action>', { by: 'service' })` to satisfy CORE's reflection test. Idempotency is stored on the created row (`upload`/`ingest_job`), so `@Idempotent` is optional. If it is added, the service replay still holds.
5. **Wiring.**
   - The API imports `PipeModule.forRoot({ env, ...adapters })` next to `CoreModule` (today in `AppModule.forRoot`; on CORE's branch through `createApp({ imports })`).
   - It registers `UploadsController`, `IngestController` and `ContentController` in `API_CONTROLLERS`.
   - Without a queue option, the API gets a lazy send-only pg-boss.
6. **Lint rule.** PIPE never queries `folder`, `document`, `document_version` or `document_lock` outside tests.
7. **Exports.** `packages/core/src/index.ts` exports `INGEST_SUBMISSION_PORT` / `IngestSubmissionPort` / `SubmitCheckinInput` and `RecordPageCountInput` in both branches. Keep one copy when merging.
