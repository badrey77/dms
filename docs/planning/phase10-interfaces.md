# Phase 10 interfaces: bulk and capture sources (PIPE + CORE stream)

Written by the backend stream for the UI stream. Everything below exists in `packages/contracts/src/ingest/capture.ts` (Zod, source of
truth), `packages/contracts/openapi.json` and the generated `@dms/api-client` (`ingest`, `admin`, `platform` tags). Migration `0031_bulk_capture.sql`.

## 1. Bulk import (T10.20)

`POST /api/v1/ingest/batches` is `multipart/form-data`:

| Field | Meaning |
|---|---|
| `manifest` (file, required) | CSV, UTF-8 (BOM ok), `,` or `;`. Header columns: `file` (aliases `filepath`, `file_path`, `path`, `filename`), `folder` (`folderpath`, `folder_path`), `template` (template key), then one column per field key of the template. |
| `archive` (file) | ZIP with the files. Zip bombs and path escapes are refused. |
| `s3Prefix` (text) | Instead of `archive`: objects under `tenants/<t>/inbox/<prefix>/` of the staging volume. |
| `dryRun` (text `true`) | Validate only. |
| `name` (text, optional) | Label shown in lists. |

* `file` is the path inside the archive (or below the prefix). `folder` is a folder path from the root (`/Finance/Bulk import`).
* Max 2000 rows. One `ingest_job` per row (source `bulk`, profile by the usual defaults), the manifest values and template key are pinned on the job:
  `classify` is skipped for a pinned template and `extract` applies the manifest values (source `manifest`, confidence 1).
* **Dry run**: always `200 BatchSubmitResult {dryRun: true, ok, rowCount, errors[], batch: null}`. `errors[] = {line, field?, message, text}`
  with `line` the physical CSV line and `text` the sentence `row 57: unknown template 'Invoce'`.
* **Real run**: `Idempotency-Key` required (same key and same request returns the same batch, another request with the key is 422). It is all
  or nothing: any row error gives `400 VALIDATION_FAILED` with `errors[{path: 'row 57', message, code}]` and nothing is created. Success is
  `202 BatchSubmitResult {dryRun: false, ok: true, rowCount, errors: [], batch}` and `Location: /api/v1/ingest/batches/{id}`.
* Row checks: file present and not empty and under the workspace file limit, folder exists, the submitter can create in it (same rule as ingest),
  template exists and is active, columns need a template, field keys belong to the template.
* Quotas: `files_per_batch` gives `422 QUOTA_EXCEEDED` with `limit {metric: 'filesPerBatch', limit, requested}`; the storage quota is checked for the
  whole batch. Both also apply to a dry run.

`GET /ingest/batches?submittedBy=me|all&limit&cursor` (`all` needs `admin.pipeline` or the ingest read rights), `GET /ingest/batches/{id}`:

```
IngestBatch { id, name, status: open|running|completed|failed|cancelled, sourceKind: zip|s3_prefix,
              counts {total, queued, running, review, completed, failed, cancelled}, submittedBy, createdAt, updatedAt }
```

Status: `running` while any job is queued, running or in review; then `failed` if any row failed, `cancelled` if all were cancelled, else `completed`.
`GET /ingest/batches/{id}/rows?state=&limit&cursor` returns `BatchRow {lineNo, filePath, folderPath, templateKey, values, jobId, state, documentId, error {code, message, stage}}`
ordered by line; `state` is a job status. A batch that is not yours (and you are not an operator) is `404`; so is any other workspace's.
Retry of a failed row is the existing `POST /ingest/{jobId}/retry`; the batch counts follow.

**Realtime**: `batch.updated {batchId, status}` on `/me/stream` (SSE), sent to the submitter and to `admin.pipeline` holders when the status or counts change.
Refetch `GET /ingest/batches/{id}` on it.

## 2. Capture sources (T10.21, T10.22, T10.23)

`/api/v1/capture-sources` (needs `admin.pipeline`; `403` otherwise):
`GET` list, `POST` create (201), `GET /{id}`, `PATCH /{id}` (kind is fixed; `config` replaces the whole config; `secret: null` removes it), `DELETE /{id}` (204),
`POST /{id}/poll` (202, polls now).

```
CaptureSource { id, name (unique), kind: directory|s3_prefix|imap|graph, config, hasSecret, targetFolderId, runAsUserId, enabled, pollSeconds (5..86400, default 10),
                lastPollAt, lastStatus: ok|error|null, lastError, counts {ingested, skipped, failed}, createdAt, updatedAt }
config: {kind:'directory', path, separatorBarcode?} | {kind:'s3_prefix', prefix, separatorBarcode?}
      | {kind:'imap', host, port=993, secure=true, username, mailbox='INBOX'} | {kind:'graph', azureTenantId, clientId, mailbox, folder='inbox', baseUrl?, tokenUrl?}
create/update body also takes `secret` (IMAP password, Graph client secret; sealed with the workspace key, never returned), `targetFolderId`, `runAsUserId` (default: the caller), `enabled`.
```

* Documents are ingested as `runAsUserId`, which must be able to create in `targetFolderId` (checked when the source is saved); `400 VALIDATION_FAILED` for unknown folder or user, bad path (`..`), missing secret.
* **Poller**: the worker ticks every `CAPTURE_TICK_MS` (10 s) and polls enabled sources whose last poll is older than `pollSeconds`; one failing source never blocks the others
  (its `lastStatus` becomes `error` with `lastError`). Queue `capture.poll`, per tenant.
* **directory**: `<CAPTURE_DIR_ROOT>/<path>`; files younger than 2 s are left for the next poll (still being written); a processed file moves to `processed/<yyyymmdd-hhmmss>-<name>`.
  **s3_prefix**: objects under `tenants/<t>/inbox/<prefix>/` of the staging volume (the app policy has a ListBucket statement for `tenants/*/inbox/*`; an existing stack must re-apply
  `infra/minio/dms-app-policy.json`), moved to `processed/`.
* **Never twice**: table `capture_seen(source_id, item_key unique)`; a file is keyed by name, size and time, a message by `msg:<Message-ID>`.
* **Separator sheets**: a PDF from a directory or prefix source is decoded for barcodes (sidecar `/barcodes`); every page whose barcode starts with `DMS-SEPARATOR` (or
  `config.separatorBarcode`) is dropped and splits the file: `scan.pdf` becomes `scan-1.pdf`, `scan-2.pdf`... Each part is a job (source `scan`).
* **E-mail (imap, graph)**: the message is the `.eml` document (the sidecar-side conversion renders the body to PDF as for any `.eml`); each file attachment is its own document;
  attachments are linked to the message with link type `attachment_of` (attachment to message, and the reverse direction as usual for links). Idempotent by Message-ID. IMAP marks
  messages `\Seen`, Graph sets `isRead`. The Graph adapter is tested against recorded JSON (`packages/core/src/capture/fixtures/graph`), no live calls.
* Audit actions: `capture_source.created|updated|deleted|polled`.

### Barcodes in classification and extraction (Phase 9 gap)
`classify` decodes barcodes (only when a template in the workspace has `classificationRules.barcodes`) and stores them in the stage output (`barcodes`); `extract` reuses them for
fields with an `extractionHints.barcode` hint. A sidecar without `/barcodes` (older image: 404/405/501) yields no barcodes instead of failing.

Sidecar: `POST /barcodes {source, pages?}` returns `{format, pageCount, pages: [{pageNo, barcodes: [{text, format}]}], engine}` (zxing-cpp on a 200 dpi raster).

## 3. Volumes and maintenance (T10.24, T10.25)

* Placement rules are the existing `tenant_volume` assignments (Phase 7, T7.22); Phase 10 adds the missing numbers:
  `PATCH /platform/v1/volumes/{id}` accepts `{status?, capacityBytes?}` (at least one; `capacityBytes: null` clears it) and `PlatformVolume` has `capacityBytes: number | null`.
* `GET /platform/v1/volumes/stats` (operator only; a tenant token is refused): `VolumeStatsList {items[VolumeStats {volumeId, name, role, bucket, status, isDefault, capacityBytes,
  usedBytes, objectCount, fillRatio, tenants[{tenantId, slug, usedBytes, objectCount}]}], totals, generatedAt}`. Numbers come from `file_blob`.
* `GET /platform/v1/maintenance`: last GC and scrub run per workspace.
* Tenant: `GET /api/v1/admin/maintenance` (last 20 runs per kind, `admin.pipeline`), `POST /api/v1/admin/maintenance/{gc|scrub}/run` (202, queued). `MaintenanceRun {id, kind, status:
  running|ok|error, stats, error, startedAt, finishedAt}`.
* **GC** (`maintenance.gc`, cron `15 3 * * *`): deletes `file_blob` rows (and the object) that nothing references (every foreign key to `file_blob` is discovered from the catalog)
  and are older than `BLOB_GC_GRACE_HOURS` (24). Stats `{candidates, deleted, bytes, graceHours}`.
* **Scrub** (`maintenance.scrub`, cron `45 3 * * 0`): re-hashes `BLOB_SCRUB_SAMPLE` (50) random blobs per workspace; a different hash or a missing object is listed in `stats.mismatches` /
  `stats.missing` and the run ends `error`.

## 4. OCR page fan-out (T10.26)

The `ocr` stage cuts the pages into chunks of `OCR_PAGES_PER_CALL` (2) and runs up to `OCR_PAGE_CONCURRENCY` (4) sidecar calls at once; the stage joins all chunks (sorted by page)
before it commits, so `classify` only sees complete text. The stage output records `parallel` and `pagesPerMinute`. The sidecar bounds concurrency again with its own worker count.

**Baseline** (measured on the demo stack at integration, 2026-12-19): a 24-page image-only PDF (the 300 dpi contract scan
`tools/demo/fixtures/scan-contract-300dpi.tif` repeated, A4 grey), ingested through the API into Finance / Inbox, `pagesPerMinute` read from
`ingest_stage_run.output` (stage `ocr`). Machine: 20 logical CPUs (Docker Desktop, WSL 2), sidecar `WEB_CONCURRENCY=2`, Tesseract 5.3.0, `eng`.

| `OCR_PAGE_CONCURRENCY` | `OCR_PAGES_PER_CALL` | OCR stage | pages/min |
| --- | --- | --- | --- |
| 1 (sequential) | 2 | 27.3 s | **52.8** |
| 4 (default) | 2 | 8.1 s | **178.7** (x3.4) |

Whole job (upload to completed, with normalize, renditions and indexing): 58 s sequential, 34 s with the fan-out. The int test also proves the
fan-out with a delayed fake sidecar (8 pages = 4 calls, more than 1 in flight). To measure again: ingest a scan of 20+ pages and read
`pagesPerMinute`; set `OCR_PAGE_CONCURRENCY=1` on the worker for the sequential figure.

## 5. Config

`CAPTURE_DIR_ROOT` (`/inbox`), `CAPTURE_TICK_MS` (10000), `BLOB_GC_GRACE_HOURS` (24), `BLOB_SCRUB_SAMPLE` (50), `OCR_PAGE_CONCURRENCY` (4), `OCR_PAGES_PER_CALL` (2).
Compose: `greenmail` (SMTP 3025, IMAP 3143, user `demo`/`demo`, address `demo@acme.test`) and the worker mount `tools/demo/inbox:/inbox`.

## 6. Error codes used

`VALIDATION_FAILED` (400, row errors in `errors[]`), `IDEMPOTENCY_KEY_REQUIRED`, `QUOTA_EXCEEDED` (422, `limit`), `NOT_FOUND` (batch or source of another workspace),
`PERMISSION_REQUIRED`/`403` (capture sources, maintenance), `CONFLICT` (duplicate source name).
