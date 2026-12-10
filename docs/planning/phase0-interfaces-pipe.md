# Phase 0 — PIPE interfaces for CORE and the integrator

Status: Phase 0 hand-off from the PIPE stream (T0.20–T0.24), 2026-12-10. Covers what CORE needs to
wire the Phase 1 upload/ingest/content endpoints as `501` stubs (T0.11/T0.24), and how the
`@dms/queue`, `@dms/storage`, worker and compose pieces plug into CORE's `@dms/db` and
`core/tenancy`.

## 1. Contract DTOs (T0.24)

Location: `packages/contracts/src/content/` and `packages/contracts/src/ingest/` (Zod, works with
zod 3.25+ and 4.x; written against `zod@4.6.7`). Each folder has an `index.ts`.

**Wiring needed in CORE-owned files** (PIPE did not touch them):

1. `packages/contracts/package.json`: `"zod"` dependency (CORE's branch already has `^4.6.7`).
   Until it is present, `@dms/contracts` does not compile on the PIPE branch alone.
2. `packages/contracts/src/index.ts`: `export * from './content/index.js';` and
   `export * from './ingest/index.js';` (or subpath exports `./content`, `./ingest`). Names do not
   collide with each other; check against CORE's own exports (`Sha256Hex`, `Upload*`, `Ingest*`,
   `Rendition*`, `PageText`, `StageName` are PIPE names).
3. Replace `IngestJobPage` with the shared cursor-page helper from T0.07 if one exists.

### Endpoints to stub with `501` (all under `/api/v1`, problem+json)

| Method + path | Request | Success response (Phase 1) | Notes |
|---|---|---|---|
| `POST /uploads` | body `CreateUploadRequest`; header `Idempotency-Key` (required) | `201 CreateUploadResponse` | `target.kind = single` (one presigned PUT, size ≤ `SINGLE_PUT_MAX_BYTES` 64 MiB) or `multipart` (`partSize` = `MULTIPART_PART_BYTES`, presigned part URLs). Quota/size errors: `413/422 QUOTA_EXCEEDED`, `FILE_TOO_LARGE` |
| `POST /uploads/{id}/complete` | body `CompleteUploadRequest` (`parts` for multipart only) | `200 Upload` (`status: uploaded`) | HEAD size check only (D-13); `UPLOAD_SIZE_MISMATCH`, `UPLOAD_NOT_COMPLETE` |
| `GET /uploads/{id}` | — | `200 Upload` | creator only, else 404 |
| `POST /ingest` | body `CreateIngestRequest` **or** `multipart/form-data` (`file` < 20 MB + `CreateIngestFormFields`); header `Idempotency-Key` (required) | `202 IngestJob` + `Location: /api/v1/ingest/{id}` | exactly one of `targetFolderId` / `targetDocumentId`; replay returns the same job |
| `GET /ingest/{id}` | params `IngestJobIdParam` | `200 IngestJob` | `stages` = profile stages in order (`PROFILE_STAGES`) for the UI timeline |
| `GET /ingest` | query `ListIngestQuery` (`submittedBy=me\|uuid`, `status`, `source`, `batchId`, `limit`, `cursor`) | `200 IngestJobPage` | |
| `POST /ingest/{id}/retry` | query `RetryIngestQuery` (`fromStage`) | `202 IngestJob` | Phase 2 ops; 501 until then |
| `POST /ingest/{id}/cancel` | — | `202 IngestJob` | Phase 2 ops; 501 until then |
| `GET /documents/{id}/pages/{n}` | params `PageParams`; query `GetPageQuery` (`version`, `size=thumb\|view\|zoom`, default `view`) | `200 image/webp`, `Cache-Control: private` | through `DocumentAccessService`; view audited |
| `GET /documents/{id}/thumbnail` | query `GetThumbnailQuery` | `200 image/webp` | |
| `GET /documents/{id}/content` | query `GetContentQuery` (`version`, `disposition`, default `attachment`) | `302` → presigned URL (60 s) | DOWNLOAD right; audited |
| `GET /documents/{id}/renditions` | query `version` | `200 RenditionList` | D-15 kinds (`RenditionKind`) |
| `GET /documents/{id}/pages/{n}/text` | query `version` | `200 PageText` | text layer arrives in Phase 3; 501 until then |

Enums for the UI: `UploadStatus`, `IngestJobStatus` (D-06), `StageName` / `IngestProfile` (D-04),
`IngestSource`, `StageRunStatus`, `DuplicatePolicy`, `IngestErrorCode`, `UploadErrorCode`,
`PagePreset`, `RenditionKind`.

## 2. `@dms/queue` (T0.21)

- `TenantTxRunner` — **the shape `@dms/db` `Db` must implement** (structurally, no import needed):
  `tx<T>(ctx: { tenantId: string; userId?: string }, fn: (trx: unknown) => Promise<T>): Promise<T>`.
- `defineQueue<P>(name, { platform?, retryLimit, retryDelay, retryBackoff, expireInSeconds, deadLetter, policy, parse? })`.
  Defaults: 5 retries, 10 s backoff base, 120 s expiry. `parse` can be a Zod schema's `.parse`.
- `JobQueue.send(def, payload, { tenantId, userId?, traceparent?, tx?, singletonKey?, singletonSeconds?, startAfter?, priority?, id? })`:
  - tenant queues **require** a UUID `tenantId`; platform queues **refuse** one (`TenantContextError`);
  - `tx` accepts the `trx` that `Db.tx` hands out — a **Kysely transaction is detected and wrapped
    with pg-boss `fromKysely`** — or any `{ executeSql(text, values) }`;
  - `singletonKey` is stored as `<tenantId>:<key>`; tenant id is the pg-boss `group` (per-tenant
    concurrency caps via `WorkOptions.perTenantConcurrency`, D-34 fairness).
- Stored job data: `{ v: 1, tenantId | null, userId?, traceparent?, payload }`.
- `registerTenantWorker(queue, runner, def, (job, trx) => …)` runs every job in
  `runner.tx({ tenantId, userId })`. `registerPlatformWorker` for platform queues.
- `PermanentJobError(message, code)` → no retries, straight to the dead-letter queue; other errors
  retry per queue policy.
- `fanOutToTenants` / `registerTenantCron(queue, tenants, { name, cron, target, payloadFor })`:
  platform cron `cron.<name>` → one job per active tenant on `target` (singleton per tenant).
  `ActiveTenantProvider { listActiveTenantIds(): Promise<string[]> }` — implemented by
  `core/tenancy` through `Db.platformTx`.
- Adapters: `PgBossJobQueue` (pg-boss 12, schema `pgboss`, Node ≥ 22.12) and `MemoryJobQueue`
  (deterministic, `drain()`, `fireSchedule()`, `jobsOf()`) for unit tests.
- **DB grants (CORE, T0.03/T0.05):** `dms_worker` and `dms_api` need `USAGE` on schema `pgboss`
  and DML on its tables (send happens inside their RLS transactions). Either let pg-boss install
  its schema as `dms_owner` (`migrate: true` at first start) or ship its SQL as a migration
  (`getConstructionPlans('pgboss')`) and run the worker with `migrate: false`.

## 3. `apps/worker` (T0.21)

- `WorkerModule.forRoot({ config?, queue?, runner?, tenants?, providers? })`. The integrator binds:
  - `TENANT_TX_RUNNER` → `@dms/db` `Db` (currently `UnwiredTenantTxRunner`, which rejects);
  - `ACTIVE_TENANT_PROVIDER` → `core/tenancy` (currently `UnwiredActiveTenantProvider`).
- Env: `DATABASE_URL` or `WORKER_DATABASE_URL` (required), `PGBOSS_SCHEMA` (`pgboss`),
  `WORKER_HTTP_PORT` (3001), `WORKER_HTTP_HOST`, `WORKER_QUEUES` (comma list; empty = all).
  To be folded into `@dms/config` (T0.04).
- `GET /healthz` (queue check, 503 on failure) and `GET /metrics` (`dms_jobs_settled_total`,
  `dms_job_duration_seconds`, `dms_queue_depth`, default process metrics; no tenant labels).
- Feature modules register handlers on `JobRegistry` in `onModuleInit`
  (`tenant`, `platform`, `platformCron`, `tenantCron`). `platform.heartbeat` runs every minute.
- Dockerfile for the worker is part of T0.90 (CORE).

## 4. `@dms/storage` (T0.22)

- Keys only via `tenantKeys(tenantId, { volumePrefix? })`: `blob(sha256)` →
  `tenants/<t>/sha256/ab/cd/<sha>`, `staging(uploadId)` → `tenants/<t>/uploads/<id>`,
  `quarantine(id)`, `auditAnchor(name)`, `path(...segments)`. `TenantKey` is branded; adapters
  re-validate at runtime (`InvalidKeyError`).
- `BlobStore`: `put` (streaming, returns sha256/size/etag), `get` (ranged), `head` (null when
  missing), `copy`, `delete`, `presignGet`, `presignPut` (returns headers the client must send),
  multipart (`createMultipart`, `presignUploadPart`, `uploadPart`, `listParts`,
  `completeMultipart`, `abortMultipart`).
- `S3BlobStore({ client, presignClient?, encryption?, forbiddenMeansNotFound? })` with
  `createS3Client({ endpoint, accessKeyId, secretAccessKey })` (path-style, checksums only when
  required). Use `presignClient` with the public endpoint (`http://localhost:9000`) when the API
  reaches MinIO as `http://minio:9000`. Set `forbiddenMeansNotFound: true` with the `dms-app` user
  (no ListBucket → S3 answers 403 for missing keys).
- `encryption: (tenantId) => ({ kind: 'sse-kms', kmsKeyId })` gives per-tenant SSE-KMS (D-36);
  unset = bucket default SSE-S3.
- `MemoryBlobStore` (+ `executePresigned`) for API tests; `@dms/storage/testing` exports
  `blobStoreContract` for any new adapter. `packages/testing` (T0.10) can reuse the MinIO
  Testcontainers setup from `s3-blob-store.int.test.ts`.

## 5. Compose (T0.20, `infra/compose/pipe.yml`)

| Service | Host endpoint | Notes |
|---|---|---|
| `minio` | S3 `http://localhost:9000`, console `http://localhost:9001` | image `pgsty/silo` (maintained MinIO fork; upstream stopped publishing images). Override `DMS_MINIO_IMAGE`. Root `minioadmin` / `minioadmin-dev-only` |
| `minio-bootstrap` | — | one-shot, idempotent: 5 buckets, SSE-S3, CORS, staging expiry, app user `dms-app` / `dms-app-secret` (object-only policy) |
| `clamav` | `localhost:3310` (clamd INSTREAM) | up to ~2.5 min to healthy on first start |
| `imaging` | `http://localhost:8090` | built from `services/imaging`; inside the network `http://imaging:8090` |

API/worker env (app profile, T0.90): `S3_ENDPOINT=http://minio:9000`,
`S3_PUBLIC_ENDPOINT=http://localhost:9000`, `S3_ACCESS_KEY=dms-app`, `S3_SECRET_KEY=dms-app-secret`,
`CLAMAV_HOST=clamav`, `CLAMAV_PORT=3310`, `IMAGING_URL=http://imaging:8090`. `depends_on`:
`minio-bootstrap: service_completed_successfully`, `clamav`/`imaging: service_healthy`.

Not done in Phase 0: the optional `kms` profile (KES + per-tenant keys) — Phase 7 per D-36.

## 6. Imaging sidecar (T0.23)

- `GET /healthz`; `POST /render` validates `RenderRequest` (tenant-scoped keys only) and returns
  `501 NOT_IMPLEMENTED` until T1.27. Errors are problem+json with `code`.
- Send `traceparent` on every call; the response carries the continued trace.
- Committed JSON Schemas: `services/imaging/src/dms_imaging/schemas/`. When `@dms/contracts`
  exports sidecar JSON Schema (D-26), it replaces these files and models are generated.
