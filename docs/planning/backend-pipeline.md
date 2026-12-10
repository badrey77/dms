# Backend Plan: Capture, Processing, Storage, Integrations

> **Superseded where it conflicts with [MASTER_PLAN.md](MASTER_PLAN.md) decision log (D-03, D-04, D-05, D-06, D-07, D-09, D-13, D-14, D-15, D-16, D-17, D-20, D-26, D-27, D-31, D-32–D-39 multi-tenancy).** Read MASTER_PLAN.md first; delivery sequencing follows its Phase overview and §4; its §3.5 endpoint list and §3.4 event catalogue are canonical.

Owner: Backend agent #2. Scope: README modules **01 Capture**, **02 Processing**, **04 Storage** (volumes, content-addressed blobs, renditions), **06 Integrations**; backend for build phases **3** and **6**, plus the **storage prerequisites of phase 1** that agent #1 depends on.
Status: planning draft, to be merged by the chief agent. Domain names and API conventions defer to the conception agent; where this plan names a table or endpoint, treat it as a proposal.

Fixed inputs: pnpm monorepo, TypeScript, NestJS, PostgreSQL, S3-compatible storage (MinIO locally), OIDC, Docker Compose, Postgres FTS first.

---

## 1. Service and worker layout

### 1.1 Recommendation

| Unit | Runtime | Responsibility |
|---|---|---|
| `apps/api` | NestJS (HTTP) | `POST /ingest`, presigned uploads, `GET /ingest/{id}`, batch/manifest upload, review-queue API, e-form submit, webhooks (e-sign, Graph), admin for volumes and connectors. **Never runs heavy work**: it validates, persists, enqueues. |
| `apps/worker` | NestJS standalone app (`createApplicationContext`, no HTTP except `/healthz` + `/metrics`) | Pipeline orchestrator and Node stages (normalize, classify, extract, validate, commit), pollers (watched folder, IMAP, Graph), connector calls, rendition jobs for core events, GC/scrub jobs. Scaled by replica count; queues can be split per deployment (`WORKER_QUEUES=ocr-dispatch,classify,...`). |
| `services/imaging` | **Python 3.12 sidecar**, FastAPI + uvicorn, stateless | Image cleanup, OCR, barcode decode, page rasterization, thumbnails, redaction burn-in. Reads inputs from S3 and writes outputs to S3 by key; returns a small JSON result. No DB access, no queue access. |
| `gotenberg` (container, off-the-shelf) | Go | HTML/email body to PDF, Office to PDF (LibreOffice). Used by normalize and e-forms. |
| `clamav` (container) | | Malware scan in normalize stage. |

Shared packages (proposed): `packages/storage` (BlobStore, VolumeRegistry, RenditionService), `packages/pipeline` (stage contracts, orchestrator, error types), `packages/connectors` (adapter interfaces + implementations), `packages/contracts` (zod schemas; JSON Schema exported and code-generated to Pydantic for the sidecar).

### 1.2 Why a Python sidecar for imaging/OCR

- The mature toolchain is Python/C: **ocrmypdf** (Tesseract + unpaper + deskew + PDF/A with text layer), OpenCV (blank-page detection, despeckle), **zxing-cpp** bindings (1D/2D barcodes), **pypdfium2** (fast rasterization, BSD licensed), pyvips (thumbnails, low memory).
- Node equivalents (tesseract.js, sharp) are fine for thumbnails but tesseract.js is slower and lacks ocrmypdf's PDF/A output and preprocessing.
- Keeping the sidecar **stateless HTTP** (not a queue consumer) means one queue technology, one orchestrator, one place for retries and status. Node stage handlers call the sidecar with a timeout; the sidecar scales independently (CPU-bound, `workers = cores`).
- Isolation: the sidecar parses untrusted files; run it as non-root, read-only FS, no egress except S3, memory limit, with `PIL.Image.MAX_IMAGE_PIXELS`, page-count and size caps.

### 1.3 Queue: **pg-boss** (Postgres) — recommended

- **Transactional enqueue**: pg-boss can send jobs using the caller's transaction, so "update ingest_job stage + enqueue next stage" is atomic. This removes the hardest class of pipeline bugs (lost or duplicated transitions) without an outbox relay.
- Built-in retries with backoff, expiry (timeouts), dead-letter queues, singleton keys, cron schedules (for pollers, GC, scrub). No new infrastructure (no Redis to secure, back up, and encrypt).
- Expected DMS throughput (tens of jobs/s at peak) is well within pg-boss's capacity.
- Exit path: stage handlers depend on a `JobQueue` interface, not pg-boss directly, so BullMQ or RabbitMQ can replace it if sustained load exceeds ~50 jobs/s or the primary DB becomes a bottleneck (also possible: point pg-boss at a separate Postgres instance).
- **Coordination**: agent #1 needs a queue for the search-index outbox and workflow timers. We should use one queue technology platform-wide; chief agent to confirm.

Rejected: BullMQ (needs Redis; no transactional enqueue with Postgres, so an outbox would still be required). RabbitMQ (polyglot, but more ops and same outbox requirement; the sidecar does not need to consume queues in this design).

---

## 2. Ingest job model and pipeline orchestration

### 2.1 Tables (proposal, names subject to conception agent)

```
ingest_batch   (id, source, source_ref, created_by, manifest_blob_key, target_folder_id,
                status, counts jsonb, created_at)
ingest_job     (id, batch_id, source [upload|bulk|watched_folder|email|eform|mobile|api],
                source_ref,                 -- e.g. Message-ID, file path, manifest row no
                idempotency_key UNIQUE,     -- client key or derived (source+source_ref+sha256)
                status [received|processing|needs_review|committing|completed|failed|cancelled|duplicate],
                stage, attempt, priority,
                created_by, on_behalf_of,   -- ACL + audit principal
                target_folder_id, requested_template_id, metadata_hint jsonb,
                original_blob_key, sha256, mime, page_count,
                result jsonb,               -- classification + fields with confidence + provenance
                document_id, version_id,    -- set by commit stage
                errors jsonb,               -- [{stage, code, message, at, attempt, retryable}]
                trace_id, created_at, updated_at)
ingest_job_stage (job_id, stage, status [pending|running|done|skipped|failed],
                  attempt, input_hash, output jsonb, error jsonb, worker_id,
                  started_at, finished_at, PRIMARY KEY (job_id, stage))
ingest_page    (job_id, page_no, source_blob_key, clean_blob_key, words_blob_key,
                text, ocr_confidence, is_blank, barcodes jsonb)   -- staging; copied to core `page` on commit
review_item    (id, job_id, reasons text[], status [open|claimed|resolved|rejected],
                claimed_by, lease_until, assignee_group, due_at,
                proposed jsonb, decision jsonb, decided_by, decided_at)
```

### 2.2 Stages (order fixed; 0 and 6 are additions to the README list)

| # | Stage | Where | Does | Skippable when |
|---|---|---|---|---|
| 0 | `normalize` | worker + clamav + gotenberg + sidecar | Verify sha256, sniff MIME (magic bytes, not extension), AV scan, enforce limits, convert to PDF (Office/HTML/images), split pages, rasterize page images. | never |
| 1 | `cleanup` | sidecar | Deskew, despeckle, blank-page detection (removal is a flag, originals kept). | born-digital PDF with text layer; e-forms |
| 2 | `ocr` | sidecar | Tesseract via ocrmypdf: searchable PDF + per-page text + word boxes (hOCR → JSON) + confidence. | text layer present and good; e-forms |
| 3 | `classify` | worker | Rules: barcode/cover sheet, source (mailbox/folder → type), keyword/regex scoring, manifest-supplied type. Output `{template_id, confidence, rule_id}`. ML later behind same interface. | template given by manifest/e-form |
| 4 | `extract` | worker (+ sidecar for barcodes) | Per template: zone (bbox on page against word boxes), regex over text, barcode payload, manifest/e-form values. Each field: `{value, confidence, source, page, bbox}`. | — |
| 5 | `validate` | worker + connectors | Type/required checks against template_field, normalization (dates, amounts), LOB lookups (vendor exists, PO open), duplicate check. Routes to **review** if any rule fails or confidence < threshold. | — |
| 6 | `commit` | worker → core service | Create document + version (or new version of existing doc) in core, attach blobs/pages/renditions, write field values, emit events. Idempotent on `ingest_job.id`. | — |

### 2.3 Orchestration

- **Chained stage jobs, one queue per stage** (`ingest.normalize`, `ingest.ocr`, ...). Per-queue concurrency lets CPU-heavy OCR scale apart from cheap stages.
- Handler contract:
  ```ts
  interface StageHandler { stage: StageName;
    run(job: IngestJobView, ctx: StageContext): Promise<StageResult> }
  type StageResult = { output: unknown; next: 'continue' | 'review' | 'skip-to'; skipTo?: StageName }
  ```
- Orchestrator `advance(jobId, stage, result)` in **one DB transaction**: write `ingest_job_stage` row, update `ingest_job.stage/status/result`, enqueue next stage (or create `review_item`). Stage handlers themselves never enqueue.
- Large documents: stages operate per document in phase 3. Phase 3b adds **page fan-out** for OCR (> 20 pages): one child job per page batch, join when `count(done) = page_count` (atomic counter update).

### 2.4 Idempotency

- **Entry**: `POST /ingest` accepts `Idempotency-Key`; unique `ingest_job.idempotency_key` returns the existing job on replay. Pollers derive keys (`email:<mailbox>:<Message-ID>`, `folder:<path>:<sha256>`).
- **Stage re-run**: each stage computes `input_hash` (hash of input blob keys + stage config version + engine version). If a `done` row with the same hash exists, skip. Outputs written to **deterministic keys** (content-addressed blobs, or `derived/{job_id}/{stage}/{page}`), so a retry overwrites identical content.
- **Commit**: core must accept an idempotency key (`ingest_job.id`) on document/version creation and return the existing result on replay (**interface point with agent #1**).
- **Side effects outside our DB** (IMAP move, Graph mark-read, e-sign envelope) happen only after commit and are themselves keyed and retry-safe.

### 2.5 Retries, timeouts, dead-letter

- Errors are typed: `RetryableError` (network, S3 5xx, sidecar 503/timeout, connector 429/5xx) vs `PermanentError` (corrupt file, unsupported type, malware, limit exceeded, validation code bug).
- Retryable: pg-boss `retryLimit` per stage (default 5, `retryBackoff: true`, base 10 s; OCR 3). Permanent: fail immediately.
- Timeouts (`expireInSeconds`): normalize 10 min, OCR 30 min (or per-page budget × pages), others 2 min.
- Exhausted or permanent → **dead-letter queue** `ingest.dlq` → `ingest_job.status = failed`, error recorded, event `ingest.job.failed`. Admin actions: **retry from stage**, **cancel**, **force to review**. Malware → `failed` with code `MALWARE`, blob quarantined (moved to quarantine volume, not deleted).
- Poison protection: max total attempts per job across manual retries (default 10).

### 2.6 Observability

- `GET /ingest/{id}` returns status, current stage, timeline from `ingest_job_stage`, errors, links to review item and resulting document. `GET /ingest?batch=&status=` for lists. Phase 3b: SSE `GET /ingest/{id}/events` for live progress (UI can poll first).
- OpenTelemetry tracing: `trace_id` stored on the job, propagated through queue payload and to the sidecar (`traceparent` header). Pino structured logs with `job_id`, `stage`, `attempt`.
- Prometheus metrics: `ingest_stage_duration_seconds{stage}`, `ingest_stage_failures_total{stage,code}`, `queue_depth{queue}`, `ingest_jobs_in_review`, `ocr_page_confidence` histogram, `pages_processed_total`. Alerts: DLQ > 0 growth, queue age > SLA, review backlog.
- Audit: job creation, review decisions and commit write `audit_event` via agent #1's audit service (actor = submitting user; `via = ingest`).

### 2.7 Human review queue

- Reasons: `low_classification_confidence`, `low_field_confidence`, `required_missing`, `lookup_failed`, `possible_duplicate`, `barcode_mismatch`, `manual_hold` (manifest flag).
- Thresholds configurable per template (default classify 0.80, field 0.85).
- Claim with lease (`claimed_by`, `lease_until` 15 min, renew on activity) to prevent double work. Reviewer sees page images + word boxes + proposed values with provenance; can change type, correct fields, split/merge pages (phase 3b), reject (job → `cancelled`, original kept per policy).
- Submit → orchestrator resumes at `validate` (re-checks corrections) → `commit`.
- Permissions: `review` right on target folder or template (bit in agent #1's rights mask). Queue filtered by those rights.
- API: `GET /review-items?status=open&template=`, `POST /review-items/{id}/claim`, `PUT /review-items/{id}` (draft), `POST /review-items/{id}/submit`, `POST /review-items/{id}/reject`.
- Decision for chief: review items are a lightweight table in phase 3 because the workflow engine lands in phase 4. In phase 4 they may become workflow tasks of a built-in "ingest review" definition; the API above stays stable.

### 2.8 Capture entry points (all produce `ingest_job`)

| Source | Design |
|---|---|
| Upload / API | `POST /ingest/uploads` → presigned S3 PUT (multipart for > 64 MB, `x-amz-checksum-sha256` so S3 verifies) into `staging/` → `POST /ingest {upload_id, folder, template?, metadata?}`. Small files may be POSTed multipart directly. |
| Bulk + CSV manifest | `POST /ingest/batches` with manifest (CSV: `file_path, folder_path, template, field:<name>..., idempotency_key?`) and either a ZIP upload or a source prefix in an import bucket. Manifest validated up front (dry-run mode returns row errors). One job per row; batch shows counts. |
| Watched folder / scan station | Recommended: scanners/MFPs write to an SMB/SFTP share mounted into the worker, or directly to an S3 `inbox/<station>/` prefix. Poller every 15 s; file is ready when size/mtime stable for 2 polls or a `.done` sidecar exists. Moves to `processed/` or `error/`. Folder config maps to target folder + default template. Cover/separator sheets (barcode) split batches into documents. |
| Email | `MailboxConnector` with two adapters: **MS Graph** (delta query, app-only OAuth, preferred for Microsoft 365) and **IMAP** (imapflow, UIDVALIDITY+UID cursor, OAuth2/XOAUTH2 or app password). Original `.eml` stored; body rendered to PDF via Gotenberg (remote content disabled); each attachment becomes its own job linked to the message document (`document_link type=attachment_of`, created at commit). After commit: move to `Processed` folder / set category. |
| E-forms | Form definition = JSON Schema bound to a template. `POST /forms/{id}/submissions` → render PDF (Gotenberg HTML template) → job with fields pre-filled (confidence 1.0); cleanup/OCR/classify skipped. Anonymous public forms need rate limiting + captcha (open question). |
| Mobile | Same upload API; multi-image capture → `POST /ingest {upload_ids:[...], assemble:"pdf"}`; normalize assembles a PDF. Client does edge crop; server still deskews. Resumable via S3 multipart. |
| Office add-ins | Deferred (phase 6+); they call the same `/ingest` and core check-in APIs. |

---

## 3. Storage design

### 3.1 Volumes

```
volume (id, name, kind [s3|fs], endpoint, bucket, prefix, region,
        credentials_ref,          -- reference into secret store, never the secret
        encryption [sse-s3|sse-kms|none-fs-encrypted], kms_key_id,
        object_lock [none|governance|compliance], storage_class,
        role [primary|staging|quarantine|derived|archive],
        write_enabled, status [active|read_only|draining|retired], created_at)
volume_placement_rule (id, priority, match jsonb {template_id?, folder_path_prefix?, source?}, volume_id)
```

- `VolumeRegistry` resolves the write volume by placement rules (default: the `primary` volume). Reads use `file_blob.volume_id`.
- `fs` volumes exist for on-prem; same `BlobStore` interface (`put/get/head/delete/presignGet`). Presigned reads for `fs` go through an API stream endpoint.
- Volume migration job (draining → target): copy, verify hash, update `file_blob.volume_id`, delete source after grace period. Resumable, throttled.
- Local Compose: one MinIO with buckets `dms-staging`, `dms-primary`, `dms-derived`, `dms-quarantine`.

### 3.2 Content-addressed blobs and dedup

- `file_blob (key PK, sha256, size, mime, volume_id, created_at, encryption_ctx)`; `key = "sha256:<hex>"` (allows other algorithms later). Object path: `<prefix>/sha256/<ab>/<cd>/<hex>`.
- Write path: stream upload to staging while hashing (or trust S3 checksum verification) → `HEAD` target key → if absent, server-side copy → insert `file_blob ON CONFLICT DO NOTHING` → delete staging. Hash is always computed or verified server-side; client hashes are hints.
- **Dedup is per volume** (and per tenant if multi-tenant), to avoid cross-tenant existence oracles.
- Document-level duplicate detection (same sha256 already a document in the target scope) is a **policy**, not storage: `allow` (default, both documents share the blob), `link`, `review`, `reject`.
- **Garbage collection**: no ref counts. Mark-and-sweep job finds blobs not referenced by any `document_version`, `page`, `rendition`, `ingest_job` (non-terminal or < 30 days) and older than a 7-day grace period; skips anything under legal hold (agent #1 query). Deletion is logged.
- **Scrub job**: re-hash a rolling sample (e.g. 1 percent/day) and report mismatches.

### 3.3 Renditions

```
rendition (id, version_id, page_no NULL, kind, blob_key, params_hash,
           generator, generator_version, status, created_at,
           UNIQUE (version_id, page_no, kind, params_hash))
kind: normalized_pdf | searchable_pdf | page_image | thumbnail | ocr_text | ocr_words |
      email_body_pdf | redacted_pdf | redacted_page_image | preview
```

- Originals are immutable and never overwritten; renditions live on the `derived` volume (separately encrypted, can be regenerated, cheaper storage class).
- README's `page.image_blob_key` / `page.text_blob_key` stay as convenience pointers; `rendition` is the general record.
- Page images: WebP at 150 DPI for the viewer, thumbnails 256 px. Eager for pages 1-3, lazy (on first request, single-flight per key) for the rest of large documents.
- OCR text: plain text per page in blob **and** passed to the core `page` row for FTS (indexing owned by agent #1); word boxes JSON in blob for hit highlighting and zone extraction.
- **Redacted copies**: triggered by agent #1's `annotation.redaction.applied` event. Sidecar rasterizes affected pages, burns opaque boxes, **drops the original text layer and re-OCRs the redacted raster** (never just draws a box over text), strips metadata/attachments/XMP. Output is a new rendition (or new version, per conception agent), never a change to the original. Test with a "can I still extract the redacted text" check.
- Renditions for versions created outside ingest (core check-in): worker consumes `document.version.created` and runs `normalize(render only) → ocr → index text`, without classify/extract.

### 3.4 Encryption at rest and in transit

- v1: **SSE-KMS** on S3 (AWS KMS in cloud; MinIO + KES locally/on-prem, or SSE-S3 in dev). Per-volume key, rotation via KMS.
- `fs` volumes: must sit on an encrypted filesystem (LUKS/BitLocker); registry refuses `fs` volumes without an explicit `encrypted_at_rest=true` attestation flag.
- Optional later: app-level envelope encryption (per-blob DEK wrapped by KEK) for high-sensitivity volumes; trade-off: loses server-side dedup unless convergent encryption is used (which leaks equality). Not in v1.
- Postgres: disk/TDE at platform level; connector secrets encrypted with a KMS-wrapped key or kept in a secret manager (`credentials_ref`).
- TLS to MinIO/S3, Postgres, sidecar (internal mTLS optional in prod), Gotenberg.
- Optional **S3 Object Lock** on a records/archive volume for WORM compliance (ties into agent #1's retention/legal hold); open question.

---

## 4. Ordered tasks per phase

Sizes: S <= 1 day, M 2-4 days, L 1-2 weeks.

### Phase 1 (storage prerequisites; needed by agent #1)

| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 1.1 | Compose services: MinIO (+ buckets bootstrap), Python sidecar skeleton, Gotenberg, ClamAV (profiles so they are optional) | S | `docker compose up` brings all healthy; sidecar `/healthz` ok | compose smoke script in CI |
| 1.2 | `packages/storage`: `BlobStore` (s3, fs), `VolumeRegistry`, `file_blob` + `volume` migrations | M | put/get/head/presign on MinIO and fs; streaming sha256; dedup on second put (no second object) | unit (fs, mocked s3) + integration with Testcontainers MinIO |
| 1.3 | Upload service: presigned single + multipart, staging → CAS promotion, checksum verify | M | 1 GB upload never buffered in memory; wrong checksum rejected; replay of same file returns same key | integration; memory ceiling test |
| 1.4 | `rendition` table + `RenditionService` (get-or-create, single-flight) | S | concurrent requests generate once | integration (parallel calls) |
| 1.5 | Volume admin API (`/volumes` CRUD, placement rules) | S | admin-only; placement rule chooses volume | e2e with role fixtures from agent #1 |

### Phase 3 (Capture and processing) — ordered

| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 3.1 | Queue abstraction on pg-boss, `packages/pipeline` (stage contract, orchestrator `advance` tx, error types, DLQ handler) | M | stage + transition + enqueue atomic; crash between stages loses nothing | integration: kill worker mid-stage, job resumes; duplicate delivery does not double-advance |
| 3.2 | `ingest_job`, `ingest_job_stage`, `ingest_batch`, `ingest_page` migrations; `POST /ingest`, `GET /ingest/{id}`, `GET /ingest` | M | Idempotency-Key replay returns same job; ACL check on target folder (create right) | e2e API tests; idempotency test |
| 3.3 | `apps/worker` bootstrap (NestJS context, health, metrics, OTel, pino) | S | metrics scraped; trace spans api → worker → sidecar | smoke |
| 3.4 | normalize stage: sniff, AV scan, limits, Office/image → PDF, page split, page images | L | corpus of PDF/TIFF/JPEG/PNG/DOCX/EML normalizes; EICAR quarantined; zip/decompression bomb rejected as permanent | golden-file corpus tests; security fixtures |
| 3.5 | Sidecar: `/cleanup` (deskew, despeckle, blank detect), `/ocr` (ocrmypdf, hOCR→words JSON), `/barcodes`, `/render` | L | skew of 5 degrees corrected within 0.5; blank page detected at >= 95 percent on fixture set; OCR CER < 3 percent on clean 300 DPI fixtures; outputs at deterministic keys | pytest with fixture corpus; contract tests vs generated schemas |
| 3.6 | cleanup + ocr stage handlers (call sidecar, skip rules for born-digital) | M | born-digital PDF skips OCR; scanned PDF gets text per page + searchable PDF rendition | integration with real sidecar in CI |
| 3.7 | classify stage (rule engine: barcode, source mapping, keyword/regex score) + rule admin API | M | rules versioned; explanation (`rule_id`, score) stored; fallback to `unclassified` → review | unit table tests per rule type |
| 3.8 | extract stage (regex, zone over word boxes, barcode, manifest values) + template extraction config | L | invoice fixtures: invoice no/date/amount extracted with confidence + bbox | unit + golden fixtures |
| 3.9 | validate stage (types, normalization, required, duplicate check, lookup hook stub) | M | invalid/low-confidence routes to review with reasons | unit |
| 3.10 | commit stage via agent #1 `CoreIngestPort` | M | creates document/version/pages/field values/renditions in one tx; replay creates nothing new; audit event written | integration with core module; replay test |
| 3.11 | Review queue API (claim/lease, draft, submit, reject) + resume at validate | M | two reviewers cannot claim same item; expired lease releases; submit leads to committed doc | e2e; lease expiry test with fake clock |
| 3.12 | Bulk import: CSV manifest parse/validate, dry-run, ZIP or prefix source, batch progress | M | 10k-row manifest validated < 30 s; row errors reported with line numbers; partial batch continues | unit parser; e2e small batch |
| 3.13 | Failure ops: DLQ handling, retry-from-stage, cancel, force-review endpoints | S | failed job retried from OCR without redoing normalize | integration |
| 3.14 | Watched folder poller + separator sheet splitting | M | file appearing in 2 polls stable ingested once; partial writes ignored; separator splits batch into N docs | integration with temp dir; fixture with separators |
| 3.15 | Rendition worker for core `document.version.created` (thumbnails/page images/OCR only) | S | check-in of new version gets thumbnails + text | integration |
| 3.16 | Email import: Graph adapter, then IMAP adapter; .eml + body PDF + attachments linked | L | each message ingested once (Message-ID key); cursor survives restart; attachments linked | integration with GreenMail (IMAP) container; Graph via recorded fixtures |
| 3.17 | GC + scrub jobs | S | unreferenced blob older than grace deleted; held blob never deleted | integration |
| 3.18 | OCR page fan-out for large docs, SSE progress | M | 300-page doc OCR wall time scales with sidecar replicas | load test (k6 + fixture) |
| 3.19 | Load/perf baseline | S | documented pages/min per sidecar core | perf report in CI artifact |

Phase 3 exit: upload a scanned invoice → filed, typed, fields filled, text searchable, or waiting in review with reasons; every stage visible on the job.

### Phase 6 (Integrations and access backends)

| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 6.1 | `packages/connectors`: base adapter, registry, `connector_instance` table, secret refs, resilience policy (cockatiel), health endpoint | M | instance config validated by schema; secrets never returned by API; circuit opens after N failures | unit with fake transport |
| 6.2 | Generic REST lookup connector (URL template + JSONPath mapping) and read-only SQL lookup connector; wire into validate stage | M | vendor lookup fills `vendor_name` from `vendor_id`; timeouts route to review, not failure | contract tests with WireMock; Testcontainers Postgres for SQL |
| 6.3 | E-forms backend (definitions bound to templates, submissions, PDF render) | M | submission becomes doc with exact field values; public forms rate-limited | e2e |
| 6.4 | Mobile upload API hardening (multi-image assemble, resumable multipart, device token scope) | S | interrupted upload resumes; assembled PDF page order preserved | e2e |
| 6.5 | E-signature connector (one vendor) + workflow step hook from agent #1 | L | envelope created from document; webhook verified + deduped; signed PDF + audit trail stored as new version; status mirrored on task | contract tests against vendor sandbox; webhook signature tests |
| 6.6 | ERP connector (vendor TBD): vendor/PO lookup + push "invoice registered" | L | lookups cached (TTL); push uses outbox + idempotency key | contract tests vs sandbox / recorded fixtures |
| 6.7 | CRM connector (vendor TBD): customer/contract lookup, link document to CRM record | M | same as 6.6 | same |
| 6.8 | SSO broker setup guidance (AD/SAML via Keycloak or Entra ID federated to OIDC) — implementation owned by agent #1 | S | documented config; SAML users log in via OIDC | manual + e2e login in Compose with Keycloak |
| 6.9 | Office add-ins | deferred | — | — |

---

## 5. Integration connector pattern

```ts
interface ConnectorDescriptor { kind: string; version: string;
  capabilities: Array<'lookup' | 'push' | 'sign' | 'mailbox' | 'webhook'>;
  configSchema: ZodSchema; secretSchema: ZodSchema; }

interface Connector { healthCheck(): Promise<HealthStatus>; }
interface LookupConnector extends Connector {
  lookup(entity: string, query: Record<string, unknown>, opts: { timeoutMs: number }): Promise<LookupResult[]>; }
interface PushConnector extends Connector {
  push(event: DomainEvent, idempotencyKey: string): Promise<PushResult>; }
interface ESignConnector extends Connector {
  createEnvelope(req: EnvelopeRequest, idempotencyKey: string): Promise<EnvelopeRef>;
  getStatus(ref: EnvelopeRef): Promise<EnvelopeStatus>;
  downloadSigned(ref: EnvelopeRef): Promise<Readable>;
  verifyWebhook(headers: Headers, rawBody: Buffer): WebhookEvent; }
interface MailboxConnector extends Connector {
  fetchSince(cursor: string | null): AsyncIterable<MailItem>;  // yields items + next cursor
  markProcessed(itemId: string): Promise<void>; }
```

- **Instances**: `connector_instance (id, kind, name, config jsonb, credentials_ref, enabled, rate_limit, cache_ttl_s, created_by)`. Admin API validates against `configSchema`.
- **Auth**: pluggable `AuthProvider`: OAuth2 client credentials (token cached until expiry minus 60 s), OAuth2 auth code + refresh (Graph delegated, stored encrypted), API key, basic, mTLS. Secrets in a secret store (env/Vault/cloud secret manager) referenced by `credentials_ref`; never in logs (pino redaction).
- **Resilience** (one wrapper for all connectors): timeout, retry with jittered backoff only for idempotent/keyed calls on 429/5xx/network (honor `Retry-After`), circuit breaker per instance, bulkhead (max concurrency), token-bucket rate limit.
- **Outbound writes** go through an outbox → queue job with idempotency key, so a DMS transaction never waits on an external system.
- **Inbound webhooks**: `POST /integrations/{instance}/webhook` verifies signature, stores raw event (`integration_event`, unique on external event id), acknowledges fast, processes async.
- **Lookups**: cached in Postgres (`lookup_cache`, TTL per instance); a lookup failure never fails a job, it routes to review with `lookup_failed`.
- **Observability**: per-instance metrics (latency, errors, circuit state), audit of outbound pushes.
- **Testing**: each adapter ships contract tests against WireMock/recorded fixtures; sandbox tests run nightly, not on every PR.

**Build order**: (1) generic REST + SQL lookup (unblocks validation, covers many ERPs without bespoke code), (2) Mailbox (Graph, then IMAP; phase 3), (3) e-signature (one vendor), (4) ERP push, (5) CRM, (6) Office add-ins.

---

## 6. Interface points with agent #1 (core platform)

| Direction | Interface | Notes |
|---|---|---|
| #2 → #1 | `CoreIngestPort.commit(cmd, idempotencyKey)` in-process (worker imports core Nest module) | Creates document or new version, pages, field values, links; ACL check as `ingest_job.created_by`; returns `{document_id, version_id}`; replay-safe. |
| #2 → #1 | Template + template_field read, folder resolve by path, ACL check (`can(user, 'create', folder)`, `'review'` right) | Review right needs a bit in the rights mask. |
| #2 → #1 | Audit service `record(event)` | Actor = user, `via=ingest|connector`. |
| #1 → #2 | `packages/storage` `BlobStore`/`RenditionService` | Core uses it for check-in uploads and page/thumbnail serving. |
| #1 → #2 events | `document.version.created`, `annotation.redaction.applied`, `legal_hold.changed` (GC), `workflow.step.signature_requested` (phase 6) | Via agent #1's outbox → queue. |
| #2 → #1 events | `ingest.job.completed/failed/needs_review`, `rendition.created`, `page.text.available` (search indexer) | Same outbox/queue conventions. |
| Shared | One queue technology, one outbox table convention, `trace_id` propagation, error envelope (conception agent) | Chief agent to confirm pg-boss. |

---

## 7. Risks

1. **OCR quality** on poor scans/handwriting: Tesseract is weak on handwriting and complex tables. Mitigation: cleanup stage, confidence-based review, pluggable `OcrEngine` interface so Azure Document Intelligence / AWS Textract / Google Document AI can be added per template.
2. **CPU cost**: Tesseract ~1-3 s/page/core. 10k pages/day is fine on 2-4 cores; 1M pages/day needs horizontal sidecar scaling or cloud OCR. Need volume figures.
3. **Untrusted file parsing** (malware, PDF exploits, decompression bombs, malicious HTML email). Mitigation: ClamAV, sandboxed sidecar, limits, Gotenberg with network disabled.
4. **Redaction leakage** if text layers or metadata survive. Mitigation: rasterize + re-OCR, automated "extract redacted text" test.
5. **Licensing**: ocrmypdf uses **Ghostscript (AGPL)**; acceptable for internal/SaaS use as a separate process but must be reviewed if the product is distributed commercially (alternative: pdfium-based rendering, commercial Ghostscript license).
6. **pg-boss load on the primary DB** at high volume. Mitigation: `JobQueue` abstraction, separate DB instance option, metrics on queue latency.
7. **Dedup side channels** across tenants. Mitigation: per-volume/tenant dedup scope.
8. **Email edge cases** (S/MIME, encrypted attachments, huge mailboxes on first sync, IMAP basic auth disabled in M365). Mitigation: Graph first, initial-sync window setting, encrypted items to review.
9. **Classification rules drift** into an unmaintainable rule set. Mitigation: versioned rules, explain output, ML phase planned.
10. **Scope creep in connectors**: each ERP/CRM is bespoke. Mitigation: generic REST/SQL lookups first; bespoke adapters only on confirmed vendors.

## 8. Open questions for the user

1. Deployment target: cloud (which provider), on-prem, or both? Is **cloud OCR** acceptable (data leaves the system), or must OCR stay local?
2. Expected volume: pages/day and peak batch size? Largest single file?
3. OCR languages (e.g. English, French, Arabic)? Any handwriting?
4. Single organization or multi-tenant?
5. Mail platform: Microsoft 365 (Graph), Google Workspace, or generic IMAP?
6. Scanners/MFPs: brand, and do they push to SMB, SFTP, email, or a vendor capture app?
7. Which e-signature vendor (DocuSign, Adobe Sign, Yousign, other), ERP (SAP, Dynamics, Odoo, ...) and CRM (Salesforce, Dynamics, ...)?
8. Identity: Entra ID/AD, existing IdP, or should we ship Keycloak as the OIDC broker?
9. Duplicate policy default: allow, link, review, or reject?
10. WORM / Object Lock required for records (regulatory, e.g. SEC 17a-4 or local equivalent)?
11. Is a commercial distribution planned (affects Ghostscript AGPL choice)?
12. Public (anonymous) e-forms required, or authenticated only?
