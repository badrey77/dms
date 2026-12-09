# DMS — Master Plan (chief architect merge)

Status: **authoritative**, 2026-12-09. Supersedes the four sub-plans where they conflict (see §2). **Start with the Phase overview below.**
Inputs: `design_handoff_dms_architecture/README.md` (scope source of truth), `conception.md` (CONC), `backend-core.md` (CORE), `backend-pipeline.md` (PIPE), `ui.md` (UI).
Fixed stack: TypeScript pnpm monorepo, NestJS, PostgreSQL 16, S3-compatible storage (MinIO locally), Postgres FTS then OpenSearch, React, OIDC.

How to read the plans: start here. For any topic, read the sub-plan section named in the decision log **with the override applied**. Where this plan is silent, the sub-plans stand. For the domain model and API conventions, CONC is the base document, amended by this plan.

---

## Phase overview

Every phase ends with a **runnable demo** that you perform yourself in the browser (§4). Phases are thin vertical slices: API, worker and UI land together, and breadth comes later. Sizes are calendar weeks with the three streams (CORE, PIPE, UI; 2–3 developers each) working in parallel. Streams work ahead on the next phase's prerequisites (§4.1).

| Phase | Goal | What you see in the demo | Est. |
|---|---|---|---|
| **0 Walking skeleton** | Stack runs; login works | `docker compose --profile app up`, log in as alice through Keycloak, see the app shell with your name and an empty "Root" folder tree | 2 wks |
| **1 First document** | Store and view a document | Create folders, upload a PDF and an image, watch "Processing" turn into thumbnails, open the viewer, check out, check in v2, browse versions, read the Activity (audit) tab | 3 wks |
| **2 Permissions & admin** | Real security | Bob cannot see or open Finance (404); alice breaks inheritance and shares a document with bob; move, trash, restore; admin deactivates a user; EICAR upload is quarantined; audit chain verifies, and tampering is detected | 3 wks |
| **3 Better reading** | Reading like a real DMS | Fast pdf.js viewing of a 120-page PDF, selectable Text view, find-in-document, download, restore an old version, Home with recent and checked-out documents, density preference | 2 wks |
| **4 Metadata** | Typed document data | Admin builds an "Invoice" template; users fill validated fields, tags and links; ETag conflict dialog; metadata history | 2 wks |
| **5 Search** | Find anything you may see | Full-text, field-range, fuzzy and folder-scoped search with facets, highlights, landing on the hit page; saved searches; bob never sees Finance hits or counts | 3 wks |
| **6 Annotations** | Mark up documents | Highlights, notes, stamps, accessible annotation list, pending redaction marks, version compare, bulk move | 2 wks |
| **7 OCR & conversion** | Scans become text | Resumable drag-and-drop upload drawer; live stage progress; a scanned TIFF becomes searchable through OCR; a DOCX is viewable; retry a failed job from a stage | 3 wks |
| **8 Auto-filing & review** | No manual typing | 5 sample invoices: 4 filed automatically with fields, 1 routed to the review queue; the indexer corrects it with click-to-capture and it is filed | 3 wks |
| **9 Bulk & capture sources** | Mass and automatic intake | CSV manifest dry run and import of 200 documents, a watched folder with separator sheets, email with attachments, volumes admin | 3 wks |
| **10 Redaction** | Safe sharing | Burn in redactions; bob sees only the redacted copy, and search no longer finds the redacted term for him | 2 wks |
| **11 Workflow approvals** | Route and approve | An invoice above 1 000 auto-starts approval; clerk and manager approve in the task inbox; a rejection returns it to `filed` | 3 wks |
| **12 SLAs & notifications** | Nothing gets stuck | A fake clock advances; the task escalates; email arrives in Mailpit; bell notifications; delegation | 2 wks |
| **13 Retention & legal holds** | Records control | Retention schedule on Invoices; declare a record; a legal hold blocks trash with the reason shown | 2 wks |
| **14 Disposition & audit explorer** | Defensible disposal | The clock jumps 8 years; due list, hold exclusion, approval by typing the batch ID, disposed stubs and certificate; auditor browses, exports and verifies the audit log | 2 wks |
| **15+ Integrations & access** | Reach outside | Rolling 1–3 week slices, each with a demo: lookups, e-forms, e-signature, ERP/CRM, public portal, mobile PWA, OpenSearch | rolling |

Mapping to the README build order (and to "Phase n" in the sub-plans, written **Bn** in §2–§3): **B1** Foundation = Phases 0–3 · **B2** Metadata & search = Phases 4–6 · **B3** Capture & processing = Phases 7–10 · **B4** Workflow = Phases 11–12 · **B5** Records = Phases 13–14 · **B6** Access & integrations = Phases 15+.

---


## 1. Executive summary

We are building a single-tenant, self-hostable DMS. It is a **NestJS modular monolith**: one shared `packages/core` library runs as two processes, `apps/api` (HTTP) and `apps/worker` (jobs). Around it sit a **Python imaging sidecar** (render, OCR, cleanup, redaction burn-in), **PostgreSQL** (metadata, ACLs, audit, the pg-boss queue, FTS) and **S3** (content-addressed, immutable blobs). The web client is a **React SPA** (browse, viewer, search, review, tasks, `/admin`). It talks to the API through a **BFF cookie session**, using a client generated from the OpenAPI spec.

Key choices:
- **Kysely** over plain-SQL migrations.
- **Allow-only shared ACLs** (13-bit mask, effective `acl_id` denormalized, deny reserved for later).
- **pg-boss** for every queue.
- A transactional **outbox** for domain events.
- **Synchronous, insert-only audit**, made tamper-evident by an asynchronous sealer.
- An **in-house JSON workflow engine**.

**One way in for content.** Every new original, whether a new document or a check-in of a new version, enters through an `ingest_job`. The job runs the canonical pipeline `scan → register → normalize → cleanup → ocr → classify → extract → validate → file`. Phase 1 runs a minimal profile (`scan, register, normalize, file`). Phases 7–8 turn on the rest. The document row exists from `register` onward, so users see "Processing" and "Needs review" states in folders.

**Three implementation streams** work in parallel. Each phase is a demo milestone, and the streams work ahead on the next phase's prerequisites so they rarely block each other:
- **CORE** (backend-core): IAM, audit, outbox, repository, metadata, search, annotations, workflow, records, notifications.
- **PIPE** (backend-pipeline): content and storage, uploads, capture, pipeline, review queue, sidecar, integrations.
- **UI** (ui): web app, design system, generated client. It starts on MSW mocks from Phase 0 contract stubs.

**Phases** (see the overview above and §4). There are **15+ small phases of 2–3 weeks**, and each ends with a demo you can run yourself:
- Phase 0 gives a running stack and login.
- Phase 1 stores and views a first document with versions and audit.
- Phases 2–3 complete the foundation (permissions, reading).
- Phases 4–6 cover metadata, search and annotations.
- Phases 7–10 cover OCR, auto-filing, bulk capture and redaction.
- Phases 11–12 cover workflow.
- Phases 13–14 cover records.
- Phase 15 onward covers integrations.

The **critical path** is:
- Phase 0: auth and DB scaffold.
- Phase 1: authorization v0, document registration, minimal pipeline, viewer.
- Phase 2: real ACLs.
- Phase 5: outbox relay and search indexer.
- Phase 7: OCR.
- Phase 8: classification and review.

Workflow and records are mostly CORE-only. They overlap with PIPE's capture work.

**What we need from the user.** The questions in §6.1 block Phase 0/1, but each has a default, so work starts now. The most consequential are tenancy (default single-tenant), production IdP and group sync (default: generic OIDC, groups claim) and audit granularity (default: per request, deduplicated views).

---

## 2. Decision log

ID format `D-xx`. "Read with" = the sub-plan sections this decision overrides.

### D-01 Query layer: Kysely + plain-SQL forward-only migrations (not Drizzle)
- **Decision.**
  - The source of truth is the SQL files in `packages/db/migrations/NNNN_name.sql`. They are forward-only, checksummed and applied by a small runner in `packages/db`.
  - Query types are generated by `kysely-codegen` from a migrated database and committed. CI regenerates them and fails on drift.
  - Raw SQL goes through Kysely's `sql` tag.
- **Rationale.**
  - The schema leans heavily on DB features: `ltree`, monthly partitions, immutability triggers, per-role grants, enums, GIN/trigram indexes and `tsvector`.
  - With Drizzle, half of this lives in hand-written SQL that drizzle-kit neither models nor diffs. That gives two sources of truth, and its drift check becomes noise.
  - With SQL as the only source and generated types, there is one truth and the types are still fully static.
  - Kysely has no hidden queries, works with `nestjs-cls` transactions, and can drive pg-boss sends inside the same transaction.
- **Read with:** CORE §0 (ORM row), §2 0.4, §4 (drizzle-kit scripts → `db:migrate`, `db:types`), §4 CI step 3 (drift = `kysely-codegen` diff). CONC ADR-03 is confirmed.

### D-02 ACL model for v1: allow-only, shared ACL objects, 13-bit mask; deny reserved
- **Decision.**
  - Use CONC §2.1: shared `acl` objects, the effective `acl_id` and `acl_inherited` denormalized on `folder`/`document`, copy-on-break inheritance, the `readable_acl_ids` SQL filter, and 404 instead of 403 when the caller lacks READ_META.
  - **v1 evaluates allow entries only.** `acl_entry.deny_mask` exists but has `CHECK (deny_mask = 0)`. Evaluation code in `@dms/domain/rights` is written as `allow & ~deny` from day one, so enabling deny later means dropping the check, adding UI, and nothing else.
  - The rights enum is **CONC's 13 bits**: READ_META, READ_CONTENT, DOWNLOAD, ANNOTATE, EDIT_META, EDIT_CONTENT, CREATE, DELETE, MANAGE_ACL, VIEW_UNREDACTED, REDACT, START_WORKFLOW, MANAGE_RECORDS. CORE's 10-bit enum is dropped.
- **Rationale.**
  - Allow-only plus inheritance breaks covers typical DMS needs.
  - It keeps the RightsMatrix UI and the property tests simple.
  - It avoids "why can't I see this" support cases.
  - The reserved column makes the later decision non-breaking. The user decides in Q-03.
- **Read with:** CORE §2 1.5, §3.1 (bit names and values, allow-only wording kept); CONC §2.1 step 2 (deny is inert in v1); UI §1.3 (right names per D-16).

### D-03 Single content entry path: every new original goes through `ingest_job`
- **Decision.**
  - `POST /ingest` is the only way to create a document with content, from B1 on.
  - A **check-in** is a facade over ingest: `POST /documents/{id}/checkin {uploadId, comment}` creates an `ingest_job(source='checkin', target_document_id)` and returns `202 + Location: /api/v1/ingest/{jobId}`.
  - The user keeps the lock until the `register` stage creates version n+1. That stage releases the lock in the same transaction.
  - A check-in without a file (release the lock, nothing else) is synchronous and returns 200.
  - **Restore-as-new-version** reuses an existing blob, needs no scan, and stays synchronous in CORE.
  - `POST /documents` without content (placeholder or metadata-only) comes in B2.
  - CORE exposes the in-process `CoreIngestPort` (`registerFromIngest`, `fileFromIngest`), which is idempotent on `ingest_job.id`. PIPE calls it.
- **Rationale.**
  - Every byte gets the same hash, MIME sniff, AV scan and rendering, whatever its origin.
  - Content-handling code exists in one place.
  - The README requires that originals be immutable and scanned before anything touches them.
- **Read with:**
  - CORE §2 1.9: "create from upload id" is removed from the public API and becomes `registerFromIngest`.
  - CORE §2 1.10, §3.4: check-in becomes async through ingest.
  - CORE §2 note under Phase 2.
  - PIPE §2.2 commit stage (split into `register` and `file`, see D-04).
  - PIPE §6 `CoreIngestPort.commit` (replaced by the two methods).
  - CONC §4.1 cross-plan note (confirmed and extended to check-in).

### D-04 Canonical pipeline stages and job profiles
- **Decision.** Stage names, in order:

  | # | Stage | Does | Phase |
  |---|---|---|---|
  | 1 | `scan` | Stream from staging, compute sha256, verify size, enforce limits, sniff MIME (magic bytes + allowlist), run the ClamAV AV scan, quarantine on hit, promote to CAS and write `file_blob`. Skipped if the blob is already `scan_status=clean` under the same signature DB version. | B1 |
  | 2 | `register` | Calls `CoreIngestPort.registerFromIngest`. It creates the document in status `captured` with v1, or adds version n+1 to the target document and releases its lock. Emits `document.captured` / `document.version_created`. | B1 |
  | 3 | `normalize` | Converts to PDF if needed (images in B1; Office/HTML/email through Gotenberg in B3). Counts pages, writes `page` rows, renders `page_image` (pages 1–3 eagerly, the rest lazily) and `thumbnail`, and extracts any embedded text layer to `ocr_text`/`ocr_words` renditions plus `page.text_blob_sha256`. The first post-register stage moves the document `captured → processing`. | B1 (PDF/TIFF/JPEG/PNG), B3 (Office/email) |
  | 4 | `cleanup` | Deskew, despeckle and blank detection. Output is a rendition; the original is never touched. | B3 |
  | 5 | `ocr` | ocrmypdf/Tesseract on cleaned pages: `searchable_pdf`, per-page text and words, confidence. Skipped when the text layer is good. | B3 |
  | 6 | `classify` | Rules: barcode, source mapping, keywords/regex, manifest. | B3 |
  | 7 | `extract` | Zones, regex, barcodes and manifest values, with confidence, page and bbox. | B3 |
  | 8 | `validate` | Types, required fields, normalization, lookups, duplicate check. Routes to `review`. | B3 |
  | 9 | `file` | Calls `CoreIngestPort.fileFromIngest`: writes template and field values, links attachments, and transitions to `filed`. | B1 |

  **Job profiles** (`ingest_job.profile`):
  - `minimal` (B1 default): scan, register, normalize, file.
  - `full` (B3 default for new documents): all nine stages.
  - `new_version` (check-in): scan, register, normalize, cleanup, ocr, file. In this profile `file` only marks the job complete and leaves document status alone.
  - `eform`: scan, register, normalize, extract (form values at confidence 1.0), validate, file.

  CONC's separate `thumbnail` stage is folded into `normalize`. The staging table `ingest_page` from PIPE is **dropped**: from `register` onward, stages write `page` and `rendition` directly against `version_id`.
- **Rationale.**
  - The scan has to happen before any parser touches the bytes, which is why it comes first.
  - The document has to exist early, so the lifecycle states and folder badges (UI §3.1) work. That puts `register` second.
  - Because there is no staging copy, there is no copy step to fail and no duplicated page model.
- **Read with:** PIPE §2.1 (`ingest_page` removed), §2.2 (stage table), §3.3 last bullet (rendition jobs for check-ins become the `new_version` profile); CONC §2.6 stage list, §4.1 note.

### D-05 One canonical monorepo layout
- See §3.1. In short:
  - CONC's `packages/core` (a Nest library with one folder per context) plus thin `apps/api` and `apps/worker`.
  - CORE's `authz-core`, `search-core` and `workflow-core` become **subpath exports of `@dms/domain`**.
  - CONC's `sdk` becomes UI's Orval-generated **`@dms/api-client`**.
  - Compose, Keycloak and PG init live in `infra/`; shared lint/ts presets live in `tooling/`.
  - The sidecar is `services/imaging`.
  - Event payload schemas live in `@dms/contracts/events`; outbox mechanics live in `@dms/events`.
  - PIPE's `packages/pipeline` becomes `packages/core/src/pipeline`; PIPE's `packages/connectors` is kept.
- **Rationale.** One shared Nest library keeps the api and worker processes identical in behavior. Pure logic stays I/O-free and testable without sprawling across packages.
- **Read with:** CONC §1.2, CORE §1, PIPE §1.1 (shared packages), UI §1.2.

### D-06 Table ownership and contexts
- See §3.3. The **Content** context (`volume`, `volume_placement_rule`, `file_blob`, `upload`, `page`, `rendition`) is owned by **PIPE**. CORE reads it only through `ContentService` and never writes it.
- **Capture/Processing** tables are PIPE's. **Repository, IAM, Audit, Metadata, Search, Annotation, Workflow, Records and Notifications** are CORE's.
- Ingest tables follow CONC naming: `ingest_job`, `ingest_item`, `ingest_stage_run` (PK job, stage, attempt), plus PIPE's `ingest_batch`.
- `ingest_job.status ∈ {queued, running, review, completed, failed, cancelled}`. A duplicate is `completed` with `result.duplicateOf` under the policies allow/link, or `failed` with code `DUPLICATE` under reject.
- **Read with:** CORE §6 risk 3 (resolved), CORE §3.5 (`version_file` dropped; `document_version.original_blob_sha256` per CONC); PIPE §2.1 (status enum, `ingest_job_stage` renamed); CONC §2.6.

### D-07 Queue: pg-boss everywhere (confirmed)
- **Decision.**
  - pg-boss (v10+, schema `pgboss`) sits behind the `@dms/queue` `JobQueue` port. There is no Redis.
  - **Two mechanisms, clear roles:**
    1. Domain events: transactional `outbox_event`, then the relay, then one pg-boss queue per consumer.
    2. Pipeline stage chaining: the orchestrator `advance()` enqueues the next stage **directly in the same transaction** (no outbox hop).
  - Broadcasts to every API instance (ACL cache invalidation, SSE fan-out) use Postgres `LISTEN/NOTIFY`, not queues.
- **Rationale.** All three plans converge on this. It gives transactional enqueue and keeps the operational footprint small. The exit path is BullMQ, or pointing pg-boss at a separate Postgres, above about 500 jobs/s.
- **Read with:** CORE §0 jobs row ("#2 may pick BullMQ" is closed); PIPE §1.3; CONC ADR-07 (accepted), §5 (relay unchanged).

### D-08 Auth: OIDC through a NestJS BFF for the web, bearer for everything else
- **Decision.**
  - `apps/api` hosts `/auth/login`, `/auth/callback`, `/auth/session` and `/auth/logout` (unversioned, same origin as the SPA) using `openid-client`, Authorization Code + PKCE, with a **confidential** Keycloak client `dms-web`.
  - Sessions are server-side in Postgres (`web_session`: id, user_id, encrypted refresh/access token, csrf_secret, idle and absolute expiry).
  - The cookie is `__Host-dms_sid`, with `HttpOnly; Secure; SameSite=Lax`. Mutations require an `X-CSRF-Token` header.
  - Defaults: idle 30 min, absolute 10 h, silent refresh with the refresh token.
  - One `PrincipalResolver` accepts **either** the session cookie **or** `Authorization: Bearer <JWT>` (validated with JWKS through `jose`, for the SDK, integrations, tests and mobile). Both produce the same `Principal {userId, groupIds, roleIds, permissions}`.
  - The user is provisioned just-in-time. Groups come from the `groups` claim at login and on refresh (SCIM later, Q-02).
  - `<img>`, `<a>` and SSE work through the cookie.
- **Rationale.** The UI requirement for cookie-authenticated binary URLs fits CONC ADR-09 and keeps tokens out of JS. CORE's stateless JWT validation stays, as one of two entry points.
- **Read with:** CORE §0 auth row, §2 1.1, §4 Keycloak client (`dms-web` confidential, not public); UI §1.1 auth row (fallback not needed), §5 0.4.

### D-09 API naming reconciliation
- The canonical endpoint list is §3.5. CONC §4.1 is the base; UI additions are adopted with the renames listed there.
- **Read with:** UI §2.2 API column and §6.1; PIPE §2.7 and §2.8 endpoint names; CORE route names.

### D-10 Lifecycle: CONC's 11 statuses, with clarified transitions
- **Statuses:** `captured, processing, review, filed, in_workflow, active, retained, disposition_pending, disposed, failed, trashed`. CORE's `deleted` becomes `trashed`; CORE's `record` becomes `retained`.
- **Amendments to CONC §3:**
  1. `captured` is set by `register`. The first later stage moves it to `processing`.
  2. On `document.filed`, if no workflow auto-start rule matches (always true before B4), Lifecycle transitions `filed → active` in the same transaction.
  3. New versions (`new_version` profile) never change status.
  4. `retained` means a declared record, with content frozen. The retention clock (`retention_start_at`, `disposition_due_at`) can also run on `active` documents. Add the transition **`active → disposition_pending`** (sweep, guard: no legal hold).
  5. `is_record` stays as a flag for approval rules after disposal.
- **Read with:** CONC §3 table; CORE §2 1.9, 5.3.

### D-11 Audit: synchronous insert-only rows, tamper evidence through an async sealer
- **Decision.**
  - Write `audit_event` in the request transaction (or right after a denial), with insert-only grants and a trigger, partitioned monthly, as CONC §2.7 and CORE §3.2 agree.
  - **Remove `prev_hash`/`hash` from `audit_event`.** A singleton `audit.seal` job runs every 5 s and appends to the insert-only `audit_seal(seq bigint pk, audit_id, occurred_at, prev_hash, hash)` in seal order. Chain order is seal order, so late-committing rows are never skipped.
  - A nightly anchor writes the head hash to the `dms-audit-archive` bucket.
  - Read granularity:
    - Every content download is audited.
    - Page, image and text views are audited as one `document.view` event per user, document and version per 30 min (in-process LRU dedupe, per instance).
    - Each list or search request is one event carrying the result ids.
- **Rationale.** CONC's per-partition advisory lock, or CORE's trigger, would serialize every writing transaction until it commits. The sealer keeps the chain off the request path. Tamper evidence lags by at most about 10 s.
- **Read with:** CONC §2.7 audit, R13; CORE §2 1.3, §3.2.

### D-12 API contract: code-first Zod, then committed OpenAPI, then Orval
- **Decision.**
  - Zod DTOs live in `@dms/contracts` and are used by controllers through `nestjs-zod`.
  - At build time the API emits OpenAPI 3.1 into `packages/contracts/openapi.json`, which is committed.
  - CI runs `oasdiff` breaking-change detection; a breaking change needs a label.
  - Orval generates `@dms/api-client` from it: fetchers, TanStack hooks, Zod and MSW. Client drift fails CI.
  - **Phase-0 contract stubs.** The Zod DTOs and 501 controller stubs for every Phase 1 endpoint land in Phase 0, so the UI builds on mocks.
- **Rationale.** This removes CONC's "spec-first YAML" as a second source of truth, and matches both CORE and UI.
- **Read with:** CONC §1.2 contracts line, ADR-17 ("source of truth" = the committed generated spec); UI §1.1 API client row.

### D-13 Upload and promotion
- **Decision.**
  - `POST /uploads` returns presigned single PUT URLs (≤ 64 MB) or multipart part URLs, all into `dms-staging`.
  - `POST /uploads/{id}/complete` only checks the object size with HEAD and marks the upload `uploaded`.
  - **All hashing, sniffing, AV scanning and CAS promotion happen in the `scan` stage** in the worker, never in the API.
  - Small files (< 20 MB) may be posted as multipart directly to `POST /ingest`. The API writes them to staging and creates the upload row.
  - Pollers (watched folder, email) create upload rows the same way.
- **Rationale.** The API never buffers or hashes large files. There is one promotion code path. CORE 1.8 (hash at complete) and PIPE 1.3 (checksum at upload) are merged into it.
- **Read with:** CORE §2 1.7 and 1.8, §3.5 upload flow; PIPE §2.8 upload row (`POST /ingest/uploads` becomes `POST /uploads`), §4 1.3; CONC §2.3 rules.

### D-14 Blob identity, dedup scope, volumes
- **Decision.**
  - `file_blob.sha256 bytea` is the PK. The storage key is `<volume prefix>/sha256/ab/cd/<hex>`.
  - Dedup is **per deployment**, which follows from D-23 single tenancy. A blob lives on the volume chosen when it was first written; the volume migration job moves it later.
  - v1 volumes are **`s3` only**. PIPE's `fs` volume is deferred until on-prem demands it (Q-15).
  - Volume `role ∈ {primary, staging, derived, quarantine, archive}`. Renditions go to `derived`.
  - Disposition **never deletes blobs**. Mark-and-sweep GC deletes after zero references plus a 7-day grace period, and never for held documents.
- **Read with:** PIPE §3.1 (fs deferred), §3.2 (key format, dedup scope); CORE §2 5.6 and §3.5 ("delete the version blobs" becomes "mark versions purged; GC deletes").

### D-15 Rendition model
- **Decision.**
  - `rendition (id, version_id, page_no null, kind, blob_sha256, params_hash, produced_by, produced_by_version, created_at)` with unique `(version_id, kind, coalesce(page_no,0), params_hash)`.
  - **A row exists only once its blob exists.** Pending work is a job, so there is no `status` column.
  - `kind ∈ {normalized_pdf, searchable_pdf, page_image, thumbnail, ocr_text, ocr_words, email_body_pdf, redacted_pdf, redacted_page_image, preview}`.
  - `page.image_blob_sha256` and `page.text_blob_sha256` remain as convenience pointers.
  - Missing page images are created on demand by `RenditionService.getOrCreate` (single-flight).
- **Read with:** CONC §2.3 (kind list), CORE §2 2.9 and §3.5 (no pending rendition rows), PIPE §3.3.

### D-16 Rights on the wire, system permissions, review access
- **Decision.**
  - Every folder and document representation, including list items, carries `rights: string[]`, using camelCase bit names (`readMeta`, `readContent`, `download`, `annotate`, `editMeta`, `editContent`, `create`, `delete`, `manageAcl`, `viewUnredacted`, `redact`, `startWorkflow`, `manageRecords`). List items also carry `lock`, `legalHold`, `status` and `processingStage`.
  - **System permissions are role-based** and separate from ACLs: `admin.users`, `admin.roles`, `admin.templates`, `admin.volumes`, `admin.pipeline`, `admin.workflows`, `capture.review`, `records.manage`, `records.legal_hold`, `records.dispose_approve`, `audit.read`, `audit.export`, `acl.break_glass`.
  - System roles: `admin`, `indexer`, `records-manager`, `auditor`.
  - **Roles never bypass the ACL for content**, as in CONC. CORE's "scoped bypasses" are removed. Admin break-glass requires a reason and emits a high-severity audit event.
  - **Review access** requires `capture.review` **and** EDIT_META on the target folder. No new right bit, which settles PIPE's "review bit".
  - UI's `viewOriginal` becomes `viewUnredacted`.
- **Read with:** CORE §3.1 guard bullets; PIPE §2.7 permissions, §6 review right; UI §1.3, S9.

### D-17 Event envelope and naming
- **Envelope** (`@dms/contracts/events`): `{eventId: uuidv7, type, version: int, occurredAt, actor: {type, id, onBehalfOf?}, aggregate: {type, id}, documentId?, traceContext, payload}`. Payloads are thin (ids, changed fields, `rowVersion`), and consumers re-read state.
- **Names** follow `<aggregate>.<event_snake_case>`, in two segments. Renames:
  - CORE `document.version.created` → `document.version_created`.
  - PIPE `ingest.job.completed` → `ingest.completed`; `ingest.job.failed` → `ingest.failed`.
  - PIPE `page.text.available` and CORE `ocr.completed` → `document.text_extracted`.
  - PIPE `annotation.redaction.applied` → `redaction.requested` (core) and `redaction.applied` (core, after the rendition exists).
  - CORE `rendition.ready` → `rendition.created`.
  - CORE `document.indexed` → `document.filed`.
  - PIPE `legal_hold.changed` → `legal_hold.applied` / `legal_hold.released`.
  - CONC `ingest.stage_completed` / `ingest.stage_failed` are **not outbox events**; they are internal queue chaining (D-07).
- The full catalogue is in §3.4.
- **Read with:** CORE §3.3, §2 2.4; PIPE §6 events rows; CONC §5 table.

### D-18 Redaction: marks in B2 (Phase 6), burn-in in B3 (Phase 10)
- **Decision.**
  - Redaction marks are `annotation.type='redaction'`, stored and filtered separately (`?type=`). They need REDACT and arrive in B2 (create, edit, list; no apply).
  - Apply is `POST /documents/{id}/versions/{n}/redactions/apply`, which returns 202 with an operation and emits `redaction.requested`. PIPE's sidecar rasterizes, burns, drops the text layer, re-OCRs, and writes `redacted_pdf` / `redacted_page_image`, emitting `rendition.created`. CORE then locks the marks and emits `redaction.applied`. This lands in **B3**.
  - Until a redacted rendition exists, users without VIEW_UNREDACTED get `409 REDACTION_PENDING` for content of a version that has applied marks.
- **Rationale.** Burn-in needs the B3 sidecar. CONC and PIPE place it in B3; CORE and UI placed it in late B2.
- **Read with:** CORE §2 2.9 (moves to B3); UI §5 2.10 (moves to B3); CONC §4.1 Annotation row.

### D-19 Annotation anchoring
- **Decision.** Annotations anchor on `(version_id, page_no)` with geometry `{page, x, y, w, h}` normalized to 0–1 in unrotated page space (the UI §3 convention), not on `page_id`. Annotations do not carry over between versions.
- **Read with:** CONC §2.7 annotation table.

### D-20 Review queue stays separate from workflow tasks
- **Decision.**
  - `review_item` is a PIPE-owned table in B3: `reasons text[]`, `status ∈ {open, claimed, resolved, rejected}`, `claimed_by`, `lease_until` (15 min), `proposed jsonb`, `decision jsonb`.
  - It is **not** migrated to workflow tasks in B4. The UI may add a combined "My work" view later.
  - API: `GET /review-items`, `GET /review-items/{id}`, `POST …/claim`, `POST …/release`, `PUT /review-items/{id}` (draft), `POST …/submit`, `POST …/reject`.
- **Rationale.** A review is a high-throughput capture-correction loop that resumes a pipeline job. A task is a business approval on a filed document. Merging them would couple B3 to B4.
- **Read with:** PIPE §2.7 last bullet; CONC §2.6 `review_item`, §4.1 Processing row (`resolve` becomes `submit`); UI S14 and S15.

### D-21 Metadata model details
- **Decision.**
  - Use CONC typed EAV `field_value`.
  - Field types: CONC's list (`text, number, money, date, datetime, boolean, enum, lookup, user`).
  - **Template changes are additive** (add a field, retire a field); a breaking change needs a new template key. CORE's "immutable template versions" is dropped.
  - Metadata is **not versioned** with content. History comes from audit diffs (`GET /documents/{id}/metadata/history`, B2). UI's per-version metadata snapshot (S6) becomes this history view.
  - Link types: CONC's list plus `reply_to`.
- **Read with:** CORE §2 2.1, 2.3; UI S6, §6.1 item 7.

### D-22 Locking, concurrency, folders
- **Decision.**
  - Use the `document_lock` table (CONC), not columns on `document`.
  - `row_version` drives the ETag (`W/"<n>"`). `If-Match` is required on PUT, PATCH, DELETE and check-in.
  - Lock expiry defaults to 7 days. Others may edit metadata during a checkout, guarded by the ETag (Q-05).
  - `DELETE /folders/{id}` trashes **empty folders only** in B1; recursive trash comes later.
  - A subtree move larger than 10k rows becomes an async operation.
- **Read with:** CORE §3.4 (columns replaced by the table), §2 1.6.

### D-23 Tenancy: single-tenant per deployment (default, pending Q-01)
- **Decision.** No `tenant_id`. Isolation comes from a separate DB, bucket and KMS key per deployment.
- **Read with:** CONC §6.4, ADR-04 (the default becomes the plan).

### D-24 Workflow engine: in-house JSON state machine on Postgres (default, pending Q-19)
- **Decision.**
  - CORE §3.7 design: a pure transition function in `@dms/domain/workflow`, effects as data, pg-boss timers, behind a `WorkflowRuntime` port.
  - There is no visual designer in v1; the admin view is read-only and enable/disable.
  - Disposition approval uses the `disposition-batches` endpoints directly, not a seeded workflow. This decouples B5 from the engine.
  - Workflow grants (CORE §3.1 `acl_grant`) are adopted for B4. They are checked on direct access only and are not added to search filtering.
- **Read with:** CORE §2 5.5 (approval via endpoints); CONC ADR-15 (accepted).

### D-25 Records details
- **Decision.**
  - Retention schedule resolution order: document > nearest folder > template, so `template.default_retention_schedule_id` is added.
  - Legal holds follow CONC: `legal_hold.scope jsonb` plus a materialized `legal_hold_item`. The `holds.reconcile` job and consumers on `document.captured` and `document.moved` cover folder and query scopes.
  - The disposition executor locks the document row `FOR UPDATE` and re-checks holds and workflow state.
  - What is kept after disposal: a stub plus a certificate (Q-21).
- **Read with:** CORE §2 5.1, 5.4, 5.6; CONC §2.7.

### D-26 Imaging sidecar (Python) and helper containers: accepted
- **Decision.**
  - `services/imaging` (FastAPI, stateless HTTP, no DB or queue access) arrives in **B1**, initially with `/render` and `/text-layer` only (pypdfium2, pyvips).
  - `/cleanup`, `/ocr`, `/barcodes` and `/redact` come in B3.
  - ClamAV runs from B1, because `scan` needs it. Gotenberg arrives in B3.
  - Sidecar request and response schemas are JSON Schema exported from `@dms/contracts`, with Pydantic generated from it.
- **Rationale.** The OCR and imaging toolchain is Python and C. Keeping the sidecar stateless means one orchestrator and one queue.
- **Read with:** PIPE §1.1, §1.2, §4 1.1; CONC (no sidecar mentioned).

### D-27 Phase scope adjustments
- **B1 adds:**
  - A **basic upload dialog** (multi-file into the current folder, presigned/multipart, job progress by polling). The full Uppy drawer with resume and CSV manifest stays in B3.
  - `GET /documents/{id}/activity` (filtered audit for anyone with READ_META), so the Activity tab works without `audit.read`.
  - `GET /me/recent-documents`.
  - `GET/PATCH /me/preferences`.
  - Text view for born-digital documents (text layer, D-04).
- **Moves to B2:** tags (UI planned them for B1).
- **B1 is read-only for volumes:** `GET /volumes` only; CRUD and placement rules come in B3.
- **OpenSearch** is not a phase; it is an adapter that ships when Q-14 volumes or relevance demand it (compose profile from B2).
- **Email import** is B3b, after the core B3 pipeline.
- **Read with:** UI §5 Phases 1 and 3, §2.2 S7; CORE §2 Phase 2 2.4; PIPE §4 1.5.

### D-28 Caching and realtime
- **Decision.**
  - The principal-set and `readable_acl_ids` caches (TTL 60 s) are invalidated with `NOTIFY acl_cache` when `acl.changed`, `acl.reassigned` or `membership.changed` happen.
  - SSE is `GET /api/v1/me/stream`, cookie-authenticated, fed by a `realtime` outbox consumer through `NOTIFY`. Event names: `ingest.updated`, `task.assigned`, `review.count`, `document.updated`, `notification`. It arrives in B3; earlier the client polls.
- **Read with:** UI §1.1 realtime row, §6.1 item 14 (`/events` becomes `/me/stream`); CONC §5 `acl.changed` consumers.

### D-29 Not in v1
- No Postgres RLS: one enforcement point, a lint rule and leak tests stand in for it; revisit after B2 performance tests.
- No `fs` volumes.
- No deny ACEs (D-02).
- No desktop client (Q-27).
- No visual workflow designer.
- No app-level envelope encryption or crypto-shredding (Q-22).
- Office add-ins come after B6.
- **Read with:** CORE §3.1 "option for later"; CONC ADR-14.

### D-30 Tooling
- **Decision.**
  - pnpm workspaces, Turborepo, TS project references, ESLint + Prettier.
  - Vitest with `unplugin-swc` and Testcontainers; Playwright and axe for the web; pytest for the sidecar.
  - GitHub Actions.
  - Dependency rules are enforced by `dependency-cruiser`: `apps/web` must not import `core`, `db` or `storage`; controllers must not import DAOs; `@dms/domain` has no I/O imports.
- All plans already agree here; the decision only records it.

### D-31 Delivery is cut into small, demo-driven phases
- **Decision.**
  - Delivery runs as Phases 0–14 plus rolling Phase 15+ slices (Phase overview, §4). Each phase is about 2–3 weeks and ends with a scripted demo the user runs (`pnpm demo:phaseN`), automated as `pnpm demo:verify N`.
  - The sub-plans' "Phase 1…6" are README build stages, written **B1…B6** here. Their task lists are re-sequenced into the delivery phases.
  - Consequences:
    - Phase 0 includes a folder read slice and the containerized `app` profile.
    - Phase 1 enforces authorization with a permissive seeded ACL (everyone: Owner on Root); real ACLs, groups and roles come in Phase 2.
    - The outbox relay waits for its first consumer (search, Phase 5). Outbox rows are written from Phase 1.
    - The audit sealer arrives in Phase 2.
    - Text layer and pdf.js arrive in Phase 3.
    - Redaction burn-in is Phase 10.
- **Rationale.** The user sees value in the browser after every phase, and thin vertical slices surface integration problems early. Anything not needed for the next demo is deferred.
- **Read with:** CORE §2 (phase tables), PIPE §4 (phase tables), UI §5 (phase tables). Use them for task detail, not for sequencing.

---

## 3. Canonical architecture

### 3.1 Monorepo layout (D-05)

```
dms/
  apps/
    api/            NestJS HTTP: controllers, guards, BFF auth, SSE. Imports @dms/core modules.
    worker/         NestJS standalone: job processors, outbox relay, schedulers, pollers. Same @dms/core.
    web/            React SPA (Vite, RR7, TanStack Query): client + /admin. features/<area>/...
    portal/         B6 (Next.js), public read-only portal, separate OIDC client + /portal/v1 scope.
    mobile/         B6 (Expo or PWA, Q-26).
  services/
    imaging/        Python 3.12 FastAPI sidecar: render, text-layer, cleanup, ocr, barcodes, redact.
  packages/
    core/           Nest library, one folder per context (src/<context>/): iam, audit, repository,
                    content, metadata, search, capture, pipeline, annotation, workflow, records,
                    notifications, integrations, platform (outbox wiring, idempotency, operations, realtime).
    domain/         Pure TS, no I/O. Subpath exports: /rights, /acl, /lifecycle, /workflow,
                    /search-query, /retention, /geometry-types.
    contracts/      Zod DTOs, error codes, pagination; /events (envelope + payload schemas);
                    openapi.json (generated, committed); JSON Schema export for the sidecar.
    api-client/     GENERATED by Orval (fetchers, TanStack hooks, Zod, MSW). Never hand-edited.
    db/             migrations/*.sql, runner, Kysely instance + generated types, Db.tx (CLS), seeds.
    storage/        BlobStore port, S3 adapter, in-memory fake, presign/multipart, contract tests.
    queue/          JobQueue port + pg-boss adapter (tx-aware send), queue registry.
    events/         Outbox writer, relay, consumer base (processed_event dedupe), NOTIFY broadcast.
    search/         SearchProvider port, PgSearchProvider, (later) OpenSearchProvider, contract suite.
    auth/           OIDC (openid-client) BFF session, JWT/JWKS (jose), PrincipalResolver, guards, decorators.
    connectors/     Connector interfaces, registry, resilience wrapper, adapters (B3 mailbox, B6 others).
    observability/  OTel, pino (redaction rules), Prometheus metrics helpers.
    config/         Runtime env schema (Zod) + loader.
    testing/        Testcontainers (PG, MinIO), template-DB cloning, test JWT issuer, factories.
    ui/             Design system: tokens, Tailwind preset, RAC components, Storybook.
    viewer-core/    Page/annotation geometry, OCR text model, pdf.js wrapper.
  tooling/          tsconfig, eslint-config, prettier, vitest presets, tailwind base.
  infra/            docker-compose.yml (+profiles), keycloak/realm-dms.json, postgres/init.sql,
                    minio/bootstrap.sh, clamav/, gotenberg/.
  tools/            dev scripts, load tests (k6), fixture corpus fetchers.
  docs/             planning/, adr/, api/, a11y/.
```
Package scope is `@dms/*`. `packages/core` may later be split into one package per context, but only if build times or team boundaries require it.

### 3.2 Modules and owners

| Context / module | Location | Owner stream | Stage (Bn) |
|---|---|---|---|
| IAM (users, groups, roles, ACL, principals, authorization) | core/iam, domain/rights, domain/acl, auth | CORE | Phase 0 (user), B1 |
| BFF auth + sessions | auth, api | CORE | Phase 0 |
| Audit (+ sealer, verify, export) | core/audit | CORE | B1 (export B5) |
| Platform (outbox, idempotency, operations, realtime/SSE) | core/platform, events, queue | CORE (queue: PIPE in Phase 0) | Phase 0–B1, SSE B3 |
| Repository (folders, documents, versions, locks, links, lifecycle) | core/repository, domain/lifecycle | CORE | B1 (links B2) |
| Content (volumes, blobs, uploads, pages, renditions, content read API, GC) | core/content, storage | PIPE | B1 (GC B3) |
| Capture (ingest API, batches, sources, pollers) | core/capture, connectors | PIPE | B1 minimal, B3 |
| Pipeline (orchestrator, stages, review queue) | core/pipeline, services/imaging | PIPE | B1 minimal, B3 |
| Metadata (templates, fields, values, tags) | core/metadata | CORE | B2 |
| Search (projection, indexer, query, saved searches) | core/search, search, domain/search-query | CORE | B2 |
| Annotation (+ redaction request) | core/annotation | CORE (burn-in: PIPE) | B2 / B3 |
| Workflow + notifications | core/workflow, core/notifications, domain/workflow | CORE | B4 |
| Records (retention, holds, disposition) | core/records, domain/retention | CORE | B5 |
| Integrations (lookups, e-sign, ERP, CRM, webhooks, e-forms) | core/integrations, connectors | PIPE | B3 (lookups stub), B6 |
| Web client + admin console | apps/web, ui, viewer-core, api-client | UI | Phase 0– |
| Portal, mobile | apps/portal, apps/mobile | UI (+ CORE for the portal API) | B6 |

### 3.3 Table ownership (a context writes only its own tables)

"Stage" columns in §3 use README build stages **Bn**; the Phase overview maps them to delivery phases.

| Table(s) | Context | Stream | Stage (Bn) |
|---|---|---|---|
| `user`, `web_session`, `user_preference` | IAM | CORE | Phase 0/B1 |
| `group`, `group_member`, `role`, `user_role`, `acl`, `acl_entry`, `acl_grant` (B4) | IAM | CORE | B1 |
| `audit_event` (partitioned), `audit_seal` | Audit | CORE | B1 |
| `outbox_event`, `processed_event`, `consumer_offset`, `idempotency_key`, `operation` | Platform | CORE | B1 |
| `folder`, `document`, `document_version`, `document_lock`, `document_link` (B2) | Repository | CORE | B1 |
| `volume`, `volume_placement_rule` (B3), `file_blob`, `upload`, `page`, `rendition` | Content | PIPE | B1 |
| `ingest_batch`, `ingest_job`, `ingest_item`, `ingest_stage_run`, `capture_source` (B3) | Capture | PIPE | B1 |
| `review_item`, `classification_rule`, `extraction_config` | Pipeline | PIPE | B3 |
| `template`, `template_field`, `field_value`, `tag`, `document_tag`, `stamp` | Metadata | CORE | B2 |
| `search_document`, `search_page`, `saved_search` | Search | CORE | B2 |
| `annotation` | Annotation | CORE | B2 |
| `workflow_def`, `workflow_instance`, `workflow_event`, `task`, `task_comment`, `notification`, `notification_setting` | Workflow/Notif. | CORE | B4 |
| `retention_schedule`, `legal_hold`, `legal_hold_item`, `disposition_batch`, `disposition_item`, `disposition_certificate` | Records | CORE | B5 |
| `connector_instance`, `integration_event`, `lookup_cache`, `webhook_subscription`, `form_definition` | Integrations | PIPE | B3/B6 |
| `pgboss.*` | Queue | (library) | Phase 0 |

Cross-context rules:
- Reads go through the owning service, never through another context's DAO. The only exception is the search projection, which the indexer builds by reading through services.
- `document.status` changes only through `DocumentLifecycleService.transition`.
- `page.text_blob_sha256` is the single place OCR or text-layer text lives. The search indexer reads it through `ContentService`.

### 3.4 Event catalogue (outbox; envelope per D-17)

| Event | Producer (stream) | Consumers | Stage (Bn) |
|---|---|---|---|
| `user.provisioned`, `membership.changed` | IAM (CORE) | ACL cache (NOTIFY), Search (none) | Phase 0/B1 |
| `acl.changed` | IAM (CORE) | ACL cache invalidation (NOTIFY) — no reindex | B1 |
| `acl.reassigned` | IAM/Repository (CORE) | Search (re-project `acl_id`), ACL cache | B1 |
| `folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed` | Repository (CORE) | Search (`folder_path` re-projection on move), Records (hold scope reconcile on move), Realtime | B1 |
| `document.captured` | Lifecycle (CORE, called by PIPE `register`) | Search (hidden projection, B2), Records (hold scope), Realtime | B1 |
| `document.processing_started`, `document.review_required`, `document.processing_failed` | Lifecycle (CORE, requested by PIPE) | Search (status), Notifications (B4: review group, uploader), Realtime | B1/B3 |
| `document.filed`, `document.activated` | Lifecycle (CORE) | Search, Workflow (auto-start rules, B4), Records (retention trigger `created`, B5) | B1 |
| `document.version_created` | Repository (CORE) | Search, Workflow (step hooks), Realtime | B1 |
| `document.renamed`, `document.moved` | Repository (CORE) | Search, Records (hold scope) | B1 |
| `document.locked`, `document.unlocked` | Repository (CORE) | Search (lock badge), Realtime, Notifications | B1 |
| `document.trashed`, `document.restored`, `document.purged` | Lifecycle (CORE) | Search, Content GC (PIPE) | B1 (purge B3) |
| `ingest.completed`, `ingest.failed` | Capture (PIPE) | Realtime (`ingest.updated`), Notifications (B4), Admin metrics | B1 |
| `document.text_extracted` | Pipeline (PIPE: normalize text layer, ocr) | Search (rebuild `search_page`) | B1 (emitted), B2 (consumed) |
| `rendition.created` | Content (PIPE) | Annotation (redaction completion), Search (thumbnail flag), Realtime | B1 |
| `document.metadata_updated`, `document.template_changed`, `document.tags_changed` | Metadata (CORE) | Search, Records (trigger `field_date`), Workflow (rules) | B2 |
| `document.link_added`, `document.link_removed` | Repository (CORE) | Search (optional) | B2 |
| `annotation.created`, `annotation.updated`, `annotation.deleted` | Annotation (CORE) | Search (note text, optional), Notifications (mentions, B4) | B2 |
| `redaction.requested` | Annotation (CORE) | Pipeline redaction burn-in (PIPE) | B3 |
| `redaction.applied` | Annotation (CORE, after `rendition.created` kind=redacted_*) | Search (re-index redacted text for non-VIEW_UNREDACTED projection) | B3 |
| `review_item.created`, `review_item.resolved` | Pipeline (PIPE) | Realtime (`review.count`), Notifications | B3 |
| `workflow.started`, `workflow.completed` | Workflow (CORE) | Lifecycle, Records (trigger `workflow_completed`), Notifications, Webhooks (B6) | B4 |
| `task.created`, `task.claimed`, `task.completed`, `task.escalated` | Workflow (CORE) | Notifications, Realtime (`task.assigned`), Webhooks | B4 |
| `workflow.connector_requested` | Workflow (CORE) | Integrations (PIPE) | B4/B6 |
| `workflow.connector_replied` | Integrations (PIPE) | Workflow (resume instance) | B6 |
| `document.record_declared`, `document.disposition_due`, `document.disposition_rejected`, `document.disposed` | Records/Lifecycle (CORE) | Search, Notifications (records managers), Content GC, Webhooks | B5 |
| `legal_hold.applied`, `legal_hold.released` | Records (CORE) | Search (hold flag), Records (eligibility), Content GC (PIPE) | B5 |

Internal queues that are not outbox events: `ingest.<stage>` (stage chaining), `ingest.dlq`, `outbox.relay`, `consumer.<name>`, `audit.seal`, `audit.partitions`, `lock.expire`, `upload.expire`, `rendition.render`, `holds.reconcile`, `retention.sweep`, `retention.recompute`, `disposition.execute`, `workflow.timer`, `gc.blobs`, `scrub.blobs`, `poll.watched_folder`, `poll.mailbox`.

### 3.5 Canonical endpoints (D-09)

All endpoints sit under `/api/v1` except `/auth/*` and `/health/*`. Conventions follow CONC §4: problem+json, cursor pagination `{items, nextCursor}` (search adds `totalEstimate`, and children support `?includeTotal=true`), ETag/If-Match, Idempotency-Key required on `POST /ingest`, `POST /uploads` and `POST /documents/{id}/checkin`, and 202 + `Location` for async work (`GET /operations/{id}` for non-ingest jobs).

**The base is CONC §4.1.** UI requests and their resolutions:

| UI request (ui.md) | Canonical | Stage (Bn) |
|---|---|---|
| `/auth/login`, `/auth/callback`, `/auth/session`, `/auth/logout` | **Add** (D-08) | Phase 0 |
| `GET /me` + roles/capabilities/preferences | `GET /me` returns profile, roles, permissions and preferences. CONC `GET /me/permissions` is **dropped** | Phase 0 |
| `GET /documents?recent=me` | **Add** `GET /me/recent-documents` (from audit views) | B1 |
| `GET /documents?checkedOutBy=me` | **Add** filter on `GET /documents` | B1 |
| `GET /folders/{id}` with `ancestors[]`; children mixing folders and docs | CONC endpoints; response adds `ancestors[]`; children items have `kind: folder or document`, `rights`, `lock`, `status`, `processingStage`, `legalHold` | B1 |
| Bulk move/delete | **Add** `POST /operations` `{kind: move or trash, ids[], targetFolderId?}` returning 202 (B1 UI loops single calls) | B2 |
| `GET/PUT /folders/{id}/acl`, `/documents/{id}/acl` | CONC (same) | B1 |
| `GET /principals?q=` | **Add** (users + groups + roles) | B1 |
| `_rights[]` | `rights: string[]` (D-16) | B1 |
| Pages `?w=` / tiles | `GET /documents/{id}/pages/{n}?version=&size=thumb,view,zoom` (fixed presets, cacheable); tiles deferred | B1 |
| OCR text + word boxes | `GET /documents/{id}/pages/{n}/text` returns `{text, words:[{t,x,y,w,h,c}], confidence, source: text_layer or ocr}` | B1 (text layer), B3 (OCR) |
| PDF passthrough with Range for pdf.js | `GET /documents/{id}/content?version=&disposition=inline` → 302 presigned (60 s); bucket CORS allows the web origin | B1 |
| Office → PDF rendition | `GET /documents/{id}/renditions` (list) + `GET /documents/{id}/renditions/{kind}` | B1 list / B3 Office |
| `GET /documents/{id}/versions/{v}/metadata` | **Replaced** by `GET /documents/{id}/metadata/history` (D-21) | B2 |
| Cancel checkout | CONC `DELETE /documents/{id}/checkout` | B1 |
| `GET/PATCH/DELETE /documents/{id}/annotations/{aid}` | CONC flat `PATCH/DELETE /annotations/{id}`; list `GET /documents/{id}/annotations?version=&type=` | B2 |
| `GET /stamps` | **Add** (admin-managed stamp catalogue) | B2 |
| `POST /documents/{id}/redactions` (marks) | Marks are annotations `type=redaction` (D-18) | B2 |
| `POST /documents/{id}/renditions/redacted` | `POST /documents/{id}/versions/{n}/redactions/apply` (202) | B3 |
| Search facets, highlights with page numbers and bboxes | `GET /search` / `POST /search` return `facets`, `highlights[{page, snippet}]`; bboxes are computed client-side from word boxes | B2 |
| `GET /search/suggest` | CONC (same) | B2 |
| `GET/PATCH/DELETE /saved-searches/{id}` | CONC uses PUT; **add PATCH** (rename/share) | B2 |
| Uploads (`POST /uploads`, presigned parts, complete) | CONC (same). PIPE's `POST /ingest/uploads` is **dropped** | B1 |
| `GET /ingest?mine=1&status=` | `GET /ingest?submittedBy=me&status=&source=&batchId=` | B1 |
| `POST /ingest/{id}/retry` | CONC (same) + `?fromStage=` | B1 / B3 |
| Bulk / CSV manifest | `POST /ingest/batches`, `GET /ingest/batches/{id}`, `GET /ingest/batches/{id}/rows?status=error`. CONC's `POST /ingest/bulk` is **renamed** | B3 |
| Review items: list, get, claim, release, submit, reject | D-20 set (CONC `resolve` → `submit`) | B3 |
| `GET /lookups/{source}?q=` | `GET /lookups/{connectorId}?entity=&q=` (replaces CONC `POST /integrations/{connector}/lookup`) | B3 stub / B6 |
| `GET /tasks/{id}`, claim, delegate, comments, counts, bulk | CONC + **add** `POST /tasks/{id}/comments`, `GET /tasks/counts`, `POST /tasks/bulk-complete`, `POST /tasks/{id}/release` | B4 |
| `GET /workflows`, `PATCH /workflows/{id}` | `GET /workflow-defs`, `PATCH /workflow-defs/{key}` (enable/disable); start stays `POST /workflows/{key}/start` | B4 |
| `GET /documents/{id}/workflows` | **Add** (instances for a document) | B4 |
| SSE `GET /events` | `GET /me/stream` (D-28) | B3 |
| `/dispositions`, approve/reject | `/disposition-batches`, `/disposition-batches/{id}/approve` and `/reject` | B5 |
| `GET /legal-holds/{id}/items` | `GET /legal-holds/{id}/documents` (CONC) | B5 |
| Retention impact preview | **Add** `GET /retention-schedules/{id}/impact` | B5 |
| `GET /audit?actor=&action=` | `GET /audit?actorId=&action=&resourceType=&resourceId=&from=&to=`; **add** `GET /documents/{id}/activity` (READ_META, filtered fields) | B1 |
| `/me/preferences` | **Add** `GET/PATCH /me/preferences` | B1 |
| Notifications + mark all read | CONC + **add** `POST /notifications/read-all` | B4 |
| `PATCH/DELETE /roles/{id}` | **Add** | B1 |
| `GET /volumes/{id}/stats`, `GET /pipeline/stats`, `/capture-sources` | **Add** `GET /volumes/{id}/stats`, `GET /admin/pipeline/stats`; CONC `/capture/sources` → **`/capture-sources`** | B3 |
| Admin jobs | CONC `GET /admin/jobs` | B3 |

---

## 4. Phases, steps and demo scripts

### 4.0 Conventions

**Step IDs** are `T<phase>.<nn>`:
- `01–19` CORE
- `20–39` PIPE
- `40–59` UI
- `90+` cross-cutting

**Sizes:** **S** ≤ 1 day, **M** 2–4 days, **L** 5–10 days.

**★** marks a step that the phase demo depends on. Steps without ★ are hardening or work-ahead, and may slip into the next phase without breaking the demo. Every step lands with tests, per the CORE §5 and UI §5.7 strategies.

**Common demo setup** (from Phase 0 on):
- **Prerequisites:** Docker Desktop (≥ 8 GB RAM for containers), Node 22 + pnpm 9. Node and pnpm are only needed for the `pnpm demo:*` helpers and for dev mode.
- **One-shot run:** `pnpm demo:phaseN`. This brings the stack up with `docker compose -f infra/docker-compose.yml --profile app up -d --build`, resets the DB and buckets, runs migrations, seeds phase *N* data (Keycloak users, folders, sample files from `tools/demo/fixtures/`, uploaded **through the real API**), and prints the demo checklist and any URLs it needs.
- **App URL:** http://localhost:8080. Nginx serves the SPA and proxies `/api`, `/auth` and `/health` to the API.
- **Other consoles:** Keycloak http://localhost:8180, Mailpit http://localhost:8025, MinIO http://localhost:9001.
- **Demo users** (password `demo`):
  - `admin`: admin
  - `alice`: finance group
  - `bob`: hr group
  - `ivan`: indexer
  - `maria`: finance manager
  - `rita`: records-manager
  - `audrey`: auditor
- **Dev mode:** `pnpm dev:up && pnpm dev` (API, worker and web with hot reload on http://localhost:5173).
- Each demo script is also committed as `docs/demo/phase-N.md` and kept green by an automated Playwright version (`pnpm demo:verify N`) in nightly CI.

### 4.1 Critical path and stream work-ahead

Phases are sequential **demo milestones**. Streams overlap by working ahead:

| During phase | CORE | PIPE | UI |
|---|---|---|---|
| 0 | scaffold, DB, API, BFF auth, folder read slice, Phase 1 stubs | compose (MinIO, ClamAV), queue + worker, storage, sidecar skeleton | shell, tokens, components, Orval + MSW, tree |
| 1 | authz v0, audit v0, documents, versions | uploads, ingest, orchestrator, scan/register/normalize/file, sidecar render | browser, upload, viewer, versions |
| 2 | full IAM/ACL, admin API, audit sealer | ingest ops (list/retry/cancel); **ahead:** sidecar text-layer (Phase 3) | ACL dialog, move/trash, admin |
| 3 | recents, preferences, restore; **ahead:** template schema (Phase 4) | text layer, lazy renditions; **ahead:** sidecar cleanup/OCR, Gotenberg (Phase 7) | pdf.js, text view |
| 4 | metadata; **ahead:** outbox relay (Phase 5) | **ahead:** OCR and cleanup stages (Phase 7) | forms, templates admin |
| 5 | search | **ahead:** classify/extract engines (Phase 8, needs the Phase 4 template schema) | search UI |
| 6 | annotations, bulk operations; **ahead:** SSE (Phase 7) | **ahead:** review queue API (Phase 8) | annotations |
| 7 | SSE | OCR, conversion, ops | upload drawer, imports |
| 8 | template extraction config; **ahead:** workflow-core (Phase 11) | classify/extract/validate, review | review queue/workbench |
| 9 | **ahead:** workflow runtime (Phase 11) | bulk, watched folder, email, volumes | manifest, volumes admin |
| 10 | redaction serving and search | burn-in | redaction UI |
| 11–12 | workflow, SLAs, notifications | **ahead:** connector framework, lookups (Phase 15) | tasks |
| 13–14 | records | e-forms, e-signature (Phase 15+) | records, audit explorer |

**Critical path (steps):**
1. Phase 0: `T0.01 → T0.05 → T0.06 → T0.08 → T0.09 → T0.46`.
2. Phase 1: `T1.01 → T1.02 → T1.06 → T1.25`, joined with the PIPE chain `T1.20 → T1.22 → T1.23 → T1.24`.
3. Then `T1.26 → T1.28 → T1.43`.
4. Then Phase 2 `T2.03`, Phase 5 `T5.01 → T5.02 → T5.04`, Phase 7 `T7.20 → T7.21`, Phase 8 `T8.21 → T8.23 → T8.41`.

**Sync points:**
- `CoreIngestPort` is frozen in Phase 0 (T0.11).
- The template schema is frozen at the end of Phase 4.
- Event schemas are frozen when a consumer starts.
- Contract PRs (`openapi.json`, `@dms/contracts/events`) need a review from the owning stream and one consuming stream.

---

### Phase 0 — Walking skeleton (~2 wks)

**Goal.** The whole stack starts with one command, a user logs in through OIDC, and the browser shows the app shell and an (empty) folder tree. Contracts for Phase 1 exist so the UI can build ahead on mocks.

**Steps.**

| ID | Stream | Step | Size | Depends on | ★ | Acceptance criteria |
|---|---|---|---|---|---|---|
| T0.01 | CORE | Monorepo bootstrap | M | — | ★ | pnpm + Turborepo + TS project refs, `tooling/` presets. Every package and app in §3.1 exists with a placeholder, `@dms/*` scope. dependency-cruiser rules (D-30) fail on a violating sample. `pnpm build lint typecheck test` green. |
| T0.02 | CORE | CI pipeline | S | T0.01 | | GitHub Actions: frozen install, turbo cache, lint, typecheck, unit, build in parallel. Placeholders for int/e2e/contract jobs. Runs on PRs. |
| T0.03 | CORE | Infra: Postgres, Keycloak, Mailpit | M | T0.01 | ★ | PG 16 with `ltree, pg_trgm, citext, unaccent, pgcrypto`; DBs `dms`, `dms_test`, `keycloak`; roles `dms_owner`, `dms_api`, `dms_worker`, `dms_records`, `dms_audit_admin`. Keycloak realm import: `dms-web` confidential, `dms-api` audience, `dms-test`; the 7 demo users; `groups` mapper. Mailpit. Healthchecks. |
| T0.04 | CORE | `config` + `observability` | S | T0.01 | ★ | Zod env fails fast with clear messages. pino with request id and redaction rules. OTel bootstrap. Prometheus helper. |
| T0.05 | CORE | `db`: migrations runner, Kysely, `Db.tx` | M | T0.03 | ★ | Forward-only SQL runner (checksums, lock); `db:migrate` idempotent; `db:reset`; `db:types` (kysely-codegen) with CI drift check; CLS-propagated tx; grants per role. |
| T0.06 | CORE | `core` skeleton + `apps/api` | M | T0.04, T0.05 | ★ | `/api/v1` prefix, problem+json filter + error-code enum, `nestjs-zod` pipe, `/health/live` and `/health/ready` (DB, S3, queue). OpenAPI 3.1 emitted to `packages/contracts/openapi.json`; CI `oasdiff`. |
| T0.07 | CORE | Contract conventions + event envelope | S | T0.06 | ★ | UUIDv7, cursor page, problem+json, ETag helpers, error codes (`DOCUMENT_LOCKED`, `LEGAL_HOLD_ACTIVE`, `INVALID_TRANSITION`, `VERSION_CONFLICT`, `ACL_DENIED`, `IDEMPOTENCY_KEY_REUSED`, `REDACTION_PENDING`, `MALWARE`, `DUPLICATE`). Event envelope (D-17) + typed registry. |
| T0.08 | CORE | Auth: BFF + bearer + `/me` | L | T0.03, T0.06 | ★ | `user`, `web_session` tables. `/auth/login`, `/auth/callback`, `/auth/session`, `/auth/logout` (PKCE, state/nonce, `__Host-` cookie, CSRF on mutations, idle and absolute expiry, refresh). Bearer JWT via JWKS. One `PrincipalResolver`. JIT user. `GET /api/v1/me`. 401 without credentials; 403 when CSRF is missing on POST. Unit + integration (test issuer) + nightly real-Keycloak e2e. |
| T0.09 | CORE | Folder read slice | M | T0.05, T0.08 | ★ | Migrations: `acl`, `acl_entry` (D-02 shape), `folder` (ltree). Seeded "Root" folder and a default ACL `everyone: Owner` (Phase 2 replaces it with real defaults). `GET /folders/root`, `GET /folders/{id}` (+ancestors), `GET /folders/{id}/children` (cursor shape, empty). Authenticated only. |
| T0.10 | CORE | `testing` package | M | T0.05, T0.22 | | Testcontainers PG + MinIO, template-DB cloning (< 300 ms), test JWT issuer + JWKS, factories. |
| T0.11 | CORE | Phase 1 contract stubs + `CoreIngestPort` | M | T0.07 | | Zod DTOs + 501 controllers for every Phase 1 CORE endpoint. `CoreIngestPort` interface reviewed by PIPE. Spectral lint with stable `operationId`s. |
| T0.20 | PIPE | Infra: MinIO, ClamAV, sidecar container | S | T0.01 | ★ | MinIO + bootstrap: buckets `dms-staging` (24 h lifecycle), `dms-primary`, `dms-derived`, `dms-quarantine`, `dms-audit-archive` (object lock), SSE-S3, CORS for the web origin. ClamAV (freshclam on boot). `services/imaging` image. All healthy < 3 min. Gotenberg profile defined but off. |
| T0.21 | PIPE | `queue` + `apps/worker` | M | T0.05 | ★ | `JobQueue` port; pg-boss adapter with tx-aware send (rollback means no job). Worker: Nest standalone, `WORKER_QUEUES`, `/healthz`, `/metrics`, no-op cron. `/health/ready` reports the queue. |
| T0.22 | PIPE | `storage` package | M | T0.20 | ★ | `BlobStore` (streaming put + sha256, ranged get, head, copy, delete, presign, multipart). S3 adapter and in-memory fake pass one contract suite on MinIO. 1 GB put < 150 MB RSS. `/health/ready` reports S3. |
| T0.23 | PIPE | Imaging sidecar skeleton | M | T0.20 | | FastAPI `/healthz`, `/render` stub, traceparent, non-root and read-only FS, caps. pytest in CI. JSON Schema → Pydantic generation with drift check. |
| T0.24 | PIPE | Phase 1 contract stubs (content, ingest) | S | T0.07 | | DTOs + 501 for uploads, ingest, content read endpoints. |
| T0.40 | UI | Web scaffold | S | T0.01 | ★ | Vite, React 19, RR7 data mode, TanStack Query, react-i18next; `packages/ui` + Storybook; `viewer-core` empty. |
| T0.41 | UI | Tokens, fonts, contrast CI | M | T0.40 | ★ | UI §4.2 tokens as CSS vars, IBM Plex self-hosted, contrast script gates CI. |
| T0.42 | UI | Orval → `api-client` + MSW | M | T0.06, T0.07 | ★ | `pnpm api:gen`; drift check; `VITE_MOCK=1` runs on generated MSW handlers. |
| T0.43 | UI | Web auth integration | M | T0.08, T0.42 | ★ | Guard on `/auth/session`, login redirect returns to the original URL, 401 triggers re-auth, expiry warning at T−2 min, logout, CSRF header in the fetcher. |
| T0.44 | UI | App shell | M | T0.40 | ★ | TopBar (user menu from `/me`), SideNav, skip link, focus on `h1` at route change, error boundaries, 403/404/offline pages, toasts, i18n keys only. axe reports 0 violations. |
| T0.45 | UI | Components batch 1 | L | T0.41 | (part) | UI §4.4 Phase 1 controls with stories in both densities, interaction tests, axe. The demo needs Button, Breadcrumbs and EmptyState first. |
| T0.46 | UI | Tree component + read-only Browse page | M | T0.45, T0.09 | ★ | RAC Tree (lazy children, APG keyboard). `/browse/:folderId?` shows tree, breadcrumbs and an empty state. URL synced. |
| T0.90 | CORE | Containerized `app` profile + `pnpm demo:phase0` | M | T0.06, T0.21, T0.40 | ★ | Dockerfiles for api, worker and web (nginx + proxy); `docker compose --profile app up` runs the whole stack; `demo:phase0` seeds and prints the checklist. |
| T0.91 | CORE | ADRs from the decision log | S | — | | One ADR per D-xx in `docs/adr/`. |

**Demo script — Phase 0.** Seed: realm users and the Root folder only.
1. `git clone https://github.com/badrey77/dms && cd dms && pnpm i && pnpm demo:phase0`. Without Node, use `docker compose -f infra/docker-compose.yml --profile app up -d --build`.
2. `docker compose -f infra/docker-compose.yml ps`. Expected: postgres, minio, keycloak, mailpit, clamav, imaging, api, worker and web are all `healthy`.
3. Open http://localhost:8080/health/ready. Expected: `{"status":"ok","db":"up","s3":"up","queue":"up"}`.
4. Open http://localhost:8080. Expected: redirect to the Keycloak login. Sign in as `alice` / `demo`.
5. Expected: the DMS shell, with "Alice Martin" in the avatar menu and the left nav (Home, Browse). Click **Browse**: the tree shows **Root**, and the content area says "This folder is empty".
6. Press Tab from the top of the page. Expected: "Skip to content" appears, and every nav item can be reached by keyboard.
7. Avatar → **Sign out**. Expected: back at the Keycloak login. In a private window open http://localhost:8080/api/v1/me. Expected: 401 `application/problem+json`.
8. (Optional) In the MinIO console (http://localhost:9001, `minio` / `minio123`) the five buckets exist.

---

### Phase 1 — First document (~3 wks)

**Goal.** A thin end-to-end slice of storing and viewing a document, through the real path: upload, ingest (`minimal` profile), viewer, versions, audit. Authorization enforcement is in place, with a permissive seeded ACL (everyone is Owner on Root). Real ACLs arrive in Phase 2.

**Deferred (not needed for this demo):** groups and roles, ACL editing, move/trash, outbox relay, audit sealer, text layer, pdf.js, ingest list/retry, lazy renditions.

**Steps.**

| ID | Stream | Step | Size | Depends on | ★ | Acceptance criteria |
|---|---|---|---|---|---|---|
| T1.01 | CORE | `@dms/domain`: rights, ACL evaluation, lifecycle | M | T0.01 | ★ | 13-bit enum + presets + wire names (D-16). `OR(allow) & ~OR(deny)` + overlays. Lifecycle table (CONC §3 + D-10) with `canTransition`. ≥ 95% coverage, fast-check properties. |
| T1.02 | CORE | Authorization v0 | M | T1.01, T0.09 | ★ | Principal set {user, everyone}. `FolderAccess.load` / `DocumentAccessService.load` are the only resource loaders (lint rule). `readableAclIds` + Kysely `aclFilter`; list repositories require a Principal. 404 without READ_META, otherwise 403. Status-visibility overlay. |
| T1.03 | CORE | Audit v0 | M | T0.06 | ★ | Monthly-partitioned `audit_event`; INSERT/SELECT grants; trigger rejects UPDATE/DELETE. `AuditService.record(tx)`; denials in a separate tx. `@Audited` + a reflection test failing on any unaudited mutating route. View dedupe (D-11). `GET /documents/{id}/activity`. |
| T1.04 | CORE | Outbox write side | S | T0.07 | | `outbox_event` + `emit(tx, evt)` validated against the registry. The relay arrives in Phase 5; rows accumulate harmlessly. |
| T1.05 | CORE | Folder create + rename | M | T1.02, T1.03 | ★ | `POST /folders`, `PATCH /folders/{id}` (name, If-Match). Unique name per parent. CREATE / EDIT_META checks. Audited; events emitted. |
| T1.06 | CORE | Documents core + lifecycle + `CoreIngestPort` | L | T1.01, T1.04, T1.05 | ★ | `document`, `document_version` (immutable trigger), `document_lock`. `DocumentLifecycleService.transition` (audit + outbox in tx). `registerFromIngest` (new doc `captured` + v1, or version n+1 on a locked target, releasing the lock) is idempotent on the job id, including under concurrent replay. `fileFromIngest` gives `filed → active`. `requestTransition` for processing and failed. |
| T1.07 | CORE | Documents read API + children with documents | M | T1.06 | ★ | `GET /documents/{id}` (rights, lock, status, processingStage, currentVersion, ETag). Children return folders and documents with D-16 list fields. `PATCH /documents/{id}` (rename, If-Match → 412/428). Audited. |
| T1.08 | CORE | Idempotency-Key middleware | S | T0.06 | ★ | `idempotency_key` table; required on the §3.5 endpoints; replay returns the stored response; reuse with a different body → 422. |
| T1.09 | CORE | Versions + checkout / check-in | M | T1.06, T1.22 | ★ | `POST/DELETE /documents/{id}/checkout` (409 `DOCUMENT_LOCKED` with the holder). `POST …/checkin`: with uploadId → `new_version` ingest job, 202 + Location; without → 200 unlock. `GET …/versions`, `GET …/versions/{n}`. Race test: two parallel checkouts give one 200. |
| T1.20 | PIPE | Content schema + `ContentService` | M | T0.05, T0.22 | ★ | `volume` (seeded primary, derived, quarantine), `file_blob` (sha256 PK, `scan_status`, `scan_engine_version`), `upload`, `page`, `rendition` (D-15); immutability triggers; `ContentService` read API; `VolumeRegistry`. |
| T1.21 | PIPE | Uploads API | M | T1.20, T1.08 | ★ | `POST /uploads` (single presigned PUT ≤ 64 MB, else multipart part URLs), `POST /uploads/{id}/complete` (HEAD size check), `GET /uploads/{id}`, `upload.expire`. Only the creator can reference an upload. |
| T1.22 | PIPE | Ingest schema + create/get API | L | T1.21, T1.02 | ★ | `ingest_batch` (table only), `ingest_job`, `ingest_item`, `ingest_stage_run`. `POST /ingest` (Idempotency-Key; uploadIds + targetFolderId or targetDocumentId; multipart < 20 MB). Checks CREATE on the folder, or EDIT_CONTENT plus lock holder. `GET /ingest/{id}` (status, stage timeline, errors, documentId). Replays return the same job. |
| T1.23 | PIPE | Pipeline orchestrator | L | T0.21, T1.22 | ★ | `StageHandler`; `advance()` in one tx (stage_run, job update, tx-aware next-stage enqueue). Profiles `minimal` and `new_version` (D-04). Retryable vs permanent errors; per-stage retry and expiry. DLQ → `failed` (+ lifecycle `failed` if registered) + `ingest.failed`. Max 10 attempts. Kill-mid-stage resume test; duplicate delivery does not double-advance. |
| T1.24 | PIPE | `scan` stage | M | T1.23, T0.20 | ★ | Streams staging, computes sha256, enforces limits, sniffs magic bytes (Phase 1 allowlist PDF, TIFF, JPEG, PNG), ClamAV INSTREAM. Infected → quarantine + `failed/MALWARE` + audit. Clean → CAS promote, `file_blob` (on conflict do nothing), upload `consumed`, duplicate policy `allow`. Fixtures: EICAR, mislabelled extension, zip bomb. |
| T1.25 | PIPE | `register` + `file` stages | S | T1.06, T1.24 | ★ | Calls `CoreIngestPort`; replay-safe; `ingest.completed`. End to end: `POST /ingest` → an active document in children. |
| T1.26 | PIPE | `normalize` v1 | M | T1.23, T1.27 | ★ | PDF, TIFF, JPEG, PNG: page count, `page` rows, `page_image` (view preset, eager up to 50 pages), `thumbnail`, `normalized_pdf` for images. Document `captured → processing` at start. Deterministic re-runs. |
| T1.27 | PIPE | Sidecar `/render` | M | T0.23 | ★ | pypdfium2/pyvips: page → WebP at presets thumb (256 px), view (150 dpi), zoom (300 dpi); multi-page TIFF; images → PDF. Caps on pixels, pages and time. Golden pytest corpus. p95 < 400 ms per page at view. |
| T1.28 | PIPE | Content read API | M | T1.02, T1.07, T1.26 | ★ | Through `DocumentAccessService`: `GET …/pages/{n}?size=` (streamed, `Cache-Control: private`, view audit), `GET …/thumbnail`, `GET …/content?version=` (DOWNLOAD, audited, 302 presigned 60 s). |
| T1.40 | UI | DataTable component | L | T0.45 | ★ | UI §5 1.1 (virtualized, multi-select, sort, column chooser, APG grid keyboard). |
| T1.41 | UI | Folder browser v1 | L | T1.40, T0.46 | ★ | Tree + grid + breadcrumbs + details panel; New folder; Rename (F2); status badges with text ("Processing", "Failed"); polls while any row is processing; URL state. |
| T1.42 | UI | Basic upload dialog (D-27) | M | T1.41 | ★ | Multi-file into the current folder: `POST /uploads` → PUT or multipart → complete → `POST /ingest` (Idempotency-Key). Per-file progress, then job polling until active or failed (reason shown). Keyboard operable. |
| T1.43 | UI | Viewer v1 (image pages) | L | T0.44 | ★ | Header, toolbar, tabs panel; page images via `?size=`; virtualization, zoom/fit/rotate (view only), page navigation, thumbnail rail. First page < 1.5 s. |
| T1.44 | UI | Versions tab | M | T1.43 | ★ | List (number, author, date, comment); view an old version with the "not current" banner. |
| T1.45 | UI | Checkout / check-in / cancel | M | T1.44, T1.42 | ★ | Lock banner; others see the holder and disabled edits; the check-in dialog uploads, then waits for the job, then shows v+1; failures shown with the reason. |
| T1.46 | UI | Activity tab | S | T1.43 | ★ | `GET /documents/{id}/activity`, paged, with actor, action and time. |
| T1.47 | UI | E2E harness + Phase 1 journey | M | T0.43 | | Playwright on the compose stack, `storageState` per user, Phase 1 demo as a spec (`pnpm demo:verify 1`), axe on every route. |
| T1.90 | CORE | `pnpm demo:phase1` | S | T1.25 | ★ | Resets the stack; seeds Root; places fixtures (`invoice-acme.pdf` 3 pages, `invoice-acme-v2.pdf`, `scan-receipt.png`, `eicar.pdf`) in `tools/demo/fixtures/`. |

**Demo script — Phase 1.** Seed: users, Root, fixture files on disk (nothing uploaded).
1. `pnpm demo:phase1`, then open http://localhost:8080 and log in as `alice`.
2. **Browse → Root → New folder** "Finance", open it, then **New folder** "Invoices 2026". Expected: tree and breadcrumbs update; the URL is `/browse/<id>`; reload keeps the view.
3. In "Invoices 2026" click **Upload**, pick `tools/demo/fixtures/invoice-acme.pdf` and `scan-receipt.png`, then confirm. Expected: two rows with a "Processing" badge, which within about 10 s show thumbnails and no badge.
4. Double-click `invoice-acme.pdf`. Expected: the viewer shows "Page 1 of 3". Zoom in, use **Next page** and the thumbnail rail.
5. Click **Check out**. Expected: banner "Checked out by you". In a private window, log in as `bob` and open the same document (everyone may read in Phase 1). Expected: "Checked out by Alice Martin", with edit actions disabled and showing that reason.
6. As alice: **Check in…**, choose `invoice-acme-v2.pdf`, comment "corrected total", confirm. Expected: "Processing new version…", then the header shows **v2** and the lock is gone.
7. **Versions** tab. Expected: v2 (yours, "corrected total") and v1. Click v1. Expected: banner "Viewing v1, not current" and the old pages.
8. **Activity** tab. Expected, newest first: viewed v1, checked in v2, checked out, viewed, created (uploaded). Each has actor and time.
9. Rename the document (**F2** in the grid) to "ACME INV-4471". Expected: saved. Renaming it at the same moment in bob's window shows "This item changed, reload?" (ETag).
10. (Optional) Upload `tools/demo/fixtures/eicar.pdf`. Expected: the upload dialog shows "Failed: malware detected" and no document appears.

---

### Phase 2 — Permissions & admin (~3 wks)

**Goal.** Real ACLs, groups and roles, administration, file operations, tamper-evident audit.

**Deferred:** audit explorer UI (Phase 14), bulk operations (Phase 6).

| ID | Stream | Step | Size | Depends on | ★ | Acceptance criteria (short) |
|---|---|---|---|---|---|---|
| T2.01 | CORE | Full IAM schema + system roles + permission catalogue | M | T1.02 | ★ | Group, group_member, role, user_role; the 4 system roles; D-16 permissions; default ACLs per seeded department. Root becomes "authenticated: Viewer, admins: Owner". |
| T2.02 | CORE | Group sync from claims | S | T2.01, T0.08 | ★ | `groups` claim → groups and memberships at login and refresh; `membership.changed`. |
| T2.03 | CORE | Authorization v1 | L | T2.01 | ★ | Principal set includes groups and roles, cached 60 s with NOTIFY invalidation; all overlays; break-glass with a reason; generated users × resources × rights matrix test. |
| T2.04 | CORE | ACL API + principals | M | T2.03 | ★ | `GET/PUT /{folders,documents}/{id}/acl`, named ACLs, effective-rights, `GET /principals?q=`, break and restore inheritance through `ltree`; `acl.changed` / `acl.reassigned`. |
| T2.05 | CORE | Identity admin API | M | T2.01 | ★ | Users list/deactivate, groups, roles CRUD, user roles. A deactivated user gets 403. |
| T2.06 | CORE | Move, trash, restore | M | T2.03 | ★ | Folder move (subtree re-path + inherited `acl_id` re-point; > 10k → operation); document move; trash (empty folders; documents per CONC §3 guards); restore; `GET /documents?status=trashed&trashedBy=me`. 10k-node move < 2 s. |
| T2.07 | CORE | Audit sealer + verify + `GET /audit` | M | T1.03, T0.21 | ★ | `audit_seal`, `audit.seal` every 5 s, `pnpm audit:verify`, nightly anchor, `GET /audit` (`audit.read`). `pnpm demo:tamper-audit` (dev only) proves detection. |
| T2.08 | CORE | Security regression suite | M | T2.04 | | 404 enumeration, children and list leaks, presigned TTL, audit coverage, CSRF, deactivated user. Nightly. |
| T2.20 | PIPE | Ingest operations | M | T1.23 | ★ | `GET /ingest?submittedBy=me&status=`, `POST /ingest/{id}/retry`, `POST /ingest/{id}/cancel`; quarantine visible with code. |
| T2.21 | PIPE | (ahead) Sidecar `/text-layer` | M | T1.27 | | See T3.20. |
| T2.40 | UI | Permissions dialog S4 | M | T2.04 | ★ | UI §5 1.10, presets, RightsMatrix, inheritance notice, break/restore, principal picker. |
| T2.41 | UI | Move dialog + drag-and-drop, trash, Trash view, restore | M | T2.06 | ★ | Keyboard alternative to drag; specific 403/409 messages; optimistic updates with rollback. |
| T2.42 | UI | Admin users + roles (A1/A2) + role-gated nav | M | T2.05 | ★ | UI §5 1.11. |
| T2.43 | UI | "My uploads" list (failed, cancel, retry) | S | T2.20 | ★ | Failure reason in text; retry offered only when retryable. |
| T2.90 | CORE | `pnpm demo:phase2` | S | all ★ | ★ | Seeds groups, Finance (finance group) and HR (hr group) trees with ingested documents; prints the URL of a Finance document. |

**Demo script — Phase 2.** Seed: groups finance and hr, folders Finance and HR with documents, ivan without roles.
1. `pnpm demo:phase2`. Note the printed Finance document URL.
2. Log in as `bob`. **Browse**. Expected: HR is visible; Finance is not. Paste the Finance URL. Expected: "Not found".
3. Log in as `alice` (another browser). Open the Finance document, **⋯ → Permissions…**. Expected: entries "inherited from Finance". Click **Break inheritance**, add `bob` with the **Reader** preset, then **Save**.
4. As bob, reload the Finance URL. Expected: the document opens read-only, with Download available and Check out hidden.
5. As alice: **Move to…** another folder, using the keyboard dialog, then drag one more document onto a tree folder. **Delete** a document, open **Trash**, **Restore** it. Expected: each action appears in the document's Activity tab.
6. Log in as `admin`. **Admin → Users**: deactivate `bob`. Expected: bob's next click shows "Your account is disabled". Reactivate him. **Admin → Roles**: give `ivan` the **indexer** role.
7. As alice, upload `eicar.pdf`. Expected: **My uploads** shows "Failed: malware detected (quarantined)", with Retry disabled.
8. In a terminal: `pnpm audit:verify`. Expected: "chain OK (N events)". Then `pnpm demo:tamper-audit && pnpm audit:verify`. Expected: "MISMATCH at seq …".
9. Log in as `audrey` and open http://localhost:8080/api/v1/audit?resourceId=<doc id>. Expected: JSON events. As bob, the same URL returns 403.

---

### Phase 3 — Better reading (~2 wks)

**Goal.** A viewer good enough for daily use, plus personal conveniences.

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T3.01 | CORE | Restore version as new (sync, same blob) | S | T1.09 | ★ |
| T3.02 | CORE | `GET /me/recent-documents`, `GET /documents?checkedOutBy=me` | S | T1.03 | ★ |
| T3.03 | CORE | `GET/PATCH /me/preferences` (+ in `/me`) | S | T0.08 | ★ |
| T3.04 | CORE | Perf smoke: 100k docs, children p95 < 200 ms, GET document p95 < 100 ms | S | T2.06 | |
| T3.20 | PIPE | Sidecar `/text-layer` (word boxes normalized 0–1) | M | T1.27 | ★ |
| T3.21 | PIPE | `normalize`: text-layer extraction → `ocr_text`, `ocr_words`, `page.text_blob_sha256`; emits `document.text_extracted` | M | T3.20 | ★ |
| T3.22 | PIPE | `RenditionService.getOrCreate` (lazy, single-flight); normalize goes back to eager pages 1–3 only | S | T1.26 | ★ |
| T3.23 | PIPE | `GET …/pages/{n}/text`, `GET …/renditions`, `GET …/content?disposition=inline` (range + CORS) | S | T3.21 | ★ |
| T3.40 | UI | pdf.js rendering + virtualization + `viewer-core` geometry | L | T3.23 | ★ |
| T3.41 | UI | Text view + word overlay + find-in-document | M | T3.40 | ★ |
| T3.42 | UI | Download (original or version) + restore as new | S | T3.01 | ★ |
| T3.43 | UI | Home S1 (recent, checked out by me) + Preferences U1 | S | T3.02, T3.03 | ★ |
| T3.90 | CORE | `pnpm demo:phase3` (adds `annual-report-120p.pdf`) | S | — | ★ |

**Demo script — Phase 3.**
1. `pnpm demo:phase3`; log in as `alice`.
2. Open "Annual report" (120 pages). Expected: page 1 shows in < 1.5 s; scrolling to page 100 stays smooth.
3. Switch the view to **Text**. Expected: selectable text. Choose **Both**, type "revenue" in Find. Expected: "1 of N", with hits highlighted on page and text; Enter moves to the next hit.
4. **Download ▾ → Original**. Expected: the PDF downloads. The Activity tab shows "downloaded".
5. On `ACME INV-4471` open the **Versions** tab, select v1, choose **Restore as new version**. Expected: v3 appears, with v3 content equal to v1.
6. Check out a document, then go **Home**. Expected: "Recently viewed" lists the documents opened above, and "Checked out by me" lists that document.
7. Avatar → **Preferences → Density: Compact**. Expected: rows shrink app-wide without reload, and the setting persists after logout and login.

---

### Phase 4 — Metadata (~2 wks)

**Goal.** Typed metadata through templates, plus tags and links.

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T4.01 | CORE | Templates + fields API (additive, D-21; `classification_rules` and extraction hints columns reserved) | M | T2.03 | ★ |
| T4.02 | CORE | `field_value` typed EAV; `GET/PUT /documents/{id}/metadata` (If-Match, 422 per field); `PUT …/template` with mapping | M | T4.01 | ★ |
| T4.03 | CORE | Tags (`GET/POST /tags?q=`, `PUT /documents/{id}/tags`) | S | T1.07 | ★ |
| T4.04 | CORE | Links (`GET/POST /documents/{id}/links`, DELETE); visibility needs READ on both ends | S | T1.07 | ★ |
| T4.05 | CORE | `GET /documents/{id}/metadata/history` (from audit diffs) | S | T4.02 | ★ |
| T4.40 | UI | DynamicForm (all field types, client validation, server errors) | L | T4.01 | ★ |
| T4.41 | UI | Metadata tab (edit mode, template change mapping, tags, links, history) | M | T4.40 | ★ |
| T4.42 | UI | Admin Templates A3 (fields CRUD, keyboard reorder, preview) | L | T4.40 | ★ |
| T4.90 | CORE | `pnpm demo:phase4` | S | — | ★ |

**Demo script — Phase 4.**
1. `pnpm demo:phase4`; log in as `admin`. Go to **Admin → Templates → New**: "Invoice" with fields Invoice no (text, required, regex `INV-\d+`), Vendor (text), Date (date, required), Amount (money). Move Amount above Date with the keyboard and save. **Preview** shows the form.
2. Log in as `alice`. On `ACME INV-4471`, open **Metadata → Template: Invoice → Edit**. Type invoice no "4471". Expected: an inline error, because the regex fails. Fix it to "INV-4471", set the date and amount, then **Save**.
3. Open the same document in a second tab, change the amount, save; then save in the first tab. Expected: the conflict dialog offers reload or compare.
4. Add tags "q4" and "paid" (autocomplete suggests existing tags). Link "scan-receipt.png" as **related**.
5. Open **Metadata → History**. Expected: each change with before and after values, and who made it.

---

### Phase 5 — Search (~3 wks)

**Goal.** Full-text and field search, filtered by ACL in SQL.

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T5.01 | CORE | Outbox relay + consumer framework (`processed_event`, DLQ, prune, NOTIFY wake-up) | M | T1.04, T0.21 | ★ |
| T5.02 | CORE | Search projection + indexer (`search_document`, per-page `search_page`; consumers per §3.4; `POST /admin/search/reindex`) | L | T5.01, T4.02, T3.21 | ★ |
| T5.03 | CORE | `@dms/domain/search-query`: parser → AST (text, phrase, `field:value`, ranges, fuzzy `~`) | M | T1.01 | ★ |
| T5.04 | CORE | `GET/POST /search` (ACL filter, folder subtree, facets, `ts_headline` highlights with page, `totalEstimate`), `GET /search/suggest` | L | T5.02, T5.03 | ★ |
| T5.05 | CORE | Saved searches (CRUD + PATCH, shared, run with the caller's rights) | S | T5.04 | ★ |
| T5.06 | CORE | `SearchProvider` contract suite + leak tests (results, counts, facets) | S | T5.04 | |
| T5.40 | UI | Search page S10 (QueryInput chips, results, snippets, preview pane, URL state) | L | T5.04 | ★ |
| T5.41 | UI | Facets (fieldset/legend, counts, Clear all) | M | T5.40 | ★ |
| T5.42 | UI | Global search box + suggestions (`/` shortcut) | S | T5.04 | ★ |
| T5.43 | UI | Saved searches (save, list S11, share) | S | T5.05 | ★ |
| T5.90 | CORE | `pnpm demo:phase5` (≈ 300 seeded documents with metadata across Finance and HR) | S | — | ★ |

**Demo script — Phase 5.**
1. `pnpm demo:phase5`; log in as `alice`. Press `/` and type "acme". Expected: suggestions; Enter opens results with highlighted snippets and the hit page number.
2. Search `vendor:"Acme SA" amount:[1000 TO 5000]`. Expected: only matching invoices. The **Document type** and **Tags** facets show counts. Tick "paid". Expected: the count updates and is announced.
3. Search "acmee~". Expected: fuzzy matches on "Acme". Set the scope to Finance/Invoices 2026. Expected: only that subtree.
4. Open a full-text hit. Expected: the viewer lands on the hit page with Find prefilled.
5. **Save search** "Big Acme invoices", shared with the finance group. Log in as `maria`: **Saved searches** shows it, and it runs with her rights.
6. Log in as `bob` and search "acme". Expected: no Finance results, and no facet count includes them, except the one document shared with him in Phase 2.
7. Rename a document, then search its new name within 5 s. Expected: found (live indexing).

---

### Phase 6 — Annotations (~2 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T6.01 | CORE | Annotations API (D-19; flat PATCH/DELETE; redaction marks need REDACT) | M | T2.03 | ★ |
| T6.02 | CORE | Stamp catalogue (`GET /stamps`, admin CRUD) | S | T6.01 | ★ |
| T6.03 | CORE | `POST /operations` bulk move/trash (202) + `GET /operations/{id}` | M | T2.06 | ★ |
| T6.40 | UI | Annotation tools (highlight, note, stamp, rectangle) + Annotations tab list (keyboard) | L | T6.01 | ★ |
| T6.41 | UI | Redaction marks (pending, hatched; no apply yet) | S | T6.40 | ★ |
| T6.42 | UI | Version compare S6 (synced pages + metadata history) | M | T3.40 | ★ |
| T6.43 | UI | Bulk move/trash from the selection bar | S | T6.03 | ★ |
| T6.90 | CORE | `pnpm demo:phase6` | S | — | ★ |

**Demo script — Phase 6.**
1. `pnpm demo:phase6`; log in as `alice`; open `ACME INV-4471`. Select "Total" in the Text view → **Highlight selection**. Add a sticky note "check VAT". Add the stamp **APPROVED**.
2. **Annotations** tab: focus each item with the keyboard; edit the note; delete the stamp. Toggle **Show: notes** off and on.
3. **Redact** tool: draw a box over the IBAN. Expected: a hatched "pending" mark, and the panel says "Redactions are applied in a later release".
4. **Versions → Compare v1 and v2**. Expected: side-by-side pages with synced scrolling.
5. In Browse, select 3 documents → **Move to…** → pick a folder. Expected: one progress toast, then all 3 move; a per-item result lists any failures.

---

### Phase 7 — OCR & conversion (~3 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T7.01 | CORE | SSE `GET /me/stream` + realtime consumer (NOTIFY fan-out) | M | T5.01 | ★ |
| T7.20 | PIPE | Sidecar `/cleanup` + `/ocr` (ocrmypdf, hOCR → words JSON, confidence) | L | T1.27 | ★ |
| T7.21 | PIPE | `cleanup` + `ocr` stages; `full` profile skeleton (classify/extract/validate pass-through); `new_version` runs OCR | M | T7.20 | ★ |
| T7.22 | PIPE | Gotenberg in `normalize` (Office, HTML, `.eml`); allowlist extended | M | T1.26 | ★ |
| T7.23 | PIPE | Retry from stage, cancel, DLQ operations; `GET /admin/jobs`, `GET /admin/pipeline/stats` | S | T2.20 | ★ |
| T7.40 | UI | Upload drawer S12 (Uppy, resumable multipart, folder upload, destination picker) | L | T1.42 | ★ |
| T7.41 | UI | SSE client + Query invalidation (polling fallback) | S | T7.01 | ★ |
| T7.42 | UI | My imports S13 (stage indicator, errors, retry from stage) | M | T7.23 | ★ |
| T7.43 | UI | Admin Pipeline monitor A5 (stats, failed jobs, bulk retry) | M | T7.23 | ★ |
| T7.90 | CORE | `pnpm demo:phase7` (fixtures: `scan-contract-300dpi.tif`, `memo.docx`, `big-1gb.pdf` generator) | S | — | ★ |

**Demo script — Phase 7.**
1. `pnpm demo:phase7`; log in as `alice`. Drag `tools/demo/fixtures/scan-contract-300dpi.tif` and `memo.docx` onto the Browse area. Expected: the upload drawer opens with the current folder as destination.
2. Open **My imports**. Expected: each job shows live stages (scan ✓ register ✓ normalize ✓ cleanup ✓ ocr …) without reloading.
3. Open the scanned contract and choose the **Text** view. Expected: OCR text with confidence. Search a phrase from it. Expected: found.
4. Open `memo.docx`. Expected: rendered pages (PDF rendition), and the original downloads as .docx.
5. Start uploading `big-1gb.pdf`, turn Wi-Fi off for 10 s and back on. Expected: the upload resumes.
6. Run `pnpm demo:break-sidecar`, upload a scan, then run `pnpm demo:fix-sidecar`. In **Admin → Pipeline**, the job is failed at `ocr`. Choose **Retry from ocr**. Expected: it completes without re-running normalize.

---

### Phase 8 — Auto-filing & review (~3 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T8.01 | CORE | Template classification and extraction config exposed in the template admin API | S | T4.01 | ★ |
| T8.20 | PIPE | `classify` (barcode, source mapping, keyword/regex scoring) + rules admin API | M | T7.21, T8.01 | ★ |
| T8.21 | PIPE | `extract` (zones on word boxes, regex, barcode, manifest values; confidence + bbox) | L | T8.20 | ★ |
| T8.22 | PIPE | `validate` (types, required, normalization, duplicate check, lookup hook stub) → review | M | T8.21 | ★ |
| T8.23 | PIPE | Review queue API (D-20: lease claim, release, draft, submit → resume at validate, reject) | M | T8.22 | ★ |
| T8.40 | UI | Review queue S14 (filters, claim/release, badge) | M | T8.23 | ★ |
| T8.41 | UI | Review workbench S15 (field ↔ bbox, click-to-capture, confidence, Ctrl+Enter) | L | T8.23 | ★ |
| T8.42 | UI | Workbench page operations (split, delete blank, rotate, reclassify) + reject | M | T8.41 | |
| T8.43 | UI | Template admin: classification rules + extraction hints | S | T8.01 | ★ |
| T8.90 | CORE | `pnpm demo:phase8` (Invoice rules + 5 invoice scans, one degraded) | S | — | ★ |

**Demo script — Phase 8.**
1. `pnpm demo:phase8`; log in as `alice`. Upload the 5 files in `tools/demo/fixtures/invoices/` to Finance/Inbox.
2. Expected within about 1 min: 4 documents are `active`, with template Invoice and invoice no, vendor, date and amount filled (Metadata tab shows confidence and source "extraction"). One shows "Needs review".
3. Log in as `ivan`. **Review queue** (badge 1) → open the item. Expected: reason "low confidence: vendor 62%"; focus is on Vendor, and the page zooms to its box.
4. Click the vendor name on the page image (click-to-capture). Expected: the field fills. Press **Ctrl+Enter**. Expected: the item is resolved and the queue is empty.
5. As alice: search `amount:>1000 vendor:"Acme SA"`. Expected: the reviewed invoice is found.

---

### Phase 9 — Bulk & capture sources (~3 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T9.20 | PIPE | Bulk import: `POST /ingest/batches` (CSV manifest, dry run, ZIP or prefix source), batch progress, row errors | M | T8.22 | ★ |
| T9.21 | PIPE | Watched folder poller (S3 inbox prefix + mounted dir) + barcode separator sheets; `/capture-sources` CRUD | M | T8.20 | ★ |
| T9.22 | PIPE | Email import: IMAP adapter (GreenMail in compose), `.eml` + body PDF + attachments with `attachment_of` links | L | T7.22 | ★ |
| T9.23 | PIPE | Email import: Microsoft Graph adapter (recorded fixtures) | M | T9.22 | |
| T9.24 | PIPE | Volumes CRUD + placement rules + `GET /volumes/{id}/stats` | S | T1.20 | ★ |
| T9.25 | PIPE | GC + scrub jobs | S | T1.20 | |
| T9.26 | PIPE | OCR page fan-out + perf baseline | M | T7.21 | |
| T9.40 | UI | CSV manifest in the upload drawer (dry-run report with line numbers) + batch view | M | T9.20 | ★ |
| T9.41 | UI | Admin Volumes A4 + capture sources | M | T9.21, T9.24 | ★ |
| T9.90 | CORE | `pnpm demo:phase9` (manifest with 200 rows, one bad row; inbox dir; demo mailbox) | S | — | ★ |

**Demo script — Phase 9.**
1. `pnpm demo:phase9`; log in as `alice`. In **Upload → Import with manifest**, choose `tools/demo/fixtures/bulk/manifest.csv` and `bulk.zip`, then **Dry run**. Expected: "row 57: unknown template 'Invoce'". Fix that row in the CSV and run the import. Expected: the batch view counts to 200 completed.
2. Copy `tools/demo/fixtures/inbox/batch-with-separators.pdf` into `tools/demo/inbox/scanner1/`. Expected: within about 30 s, 3 separate documents appear in Finance/Inbox.
3. Run `pnpm demo:send-mail` (sends an email with 2 attachments to the demo mailbox). Expected: an email document plus 2 attachment documents, linked (**Links** tab), with the body rendered as PDF.
4. Log in as `admin`. **Admin → Volumes**: capacity and object count per volume. **Admin → Capture sources**: the watched folder and the mailbox, with last-poll status.

---

### Phase 10 — Redaction (~2 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T10.01 | CORE | `POST …/versions/{n}/redactions/apply` (202), `redaction.requested` / `redaction.applied`, content serving rules (`409 REDACTION_PENDING`, `?original=true` needs VIEW_UNREDACTED), search projection from redacted text | L | T6.01, T5.02 | ★ |
| T10.20 | PIPE | Sidecar `/redact` (rasterize, burn, drop text layer, re-OCR, strip metadata) + redaction job | L | T7.20 | ★ |
| T10.21 | PIPE + CORE | Leak suite: known-secret strings across content, pages, text, thumbnails, search, highlights | M | T10.01, T10.20 | ★ |
| T10.40 | UI | Apply redactions (confirm + reason), search-and-redact, rendition switcher, progress | M | T10.01 | ★ |
| T10.90 | CORE | `pnpm demo:phase10` (document with fake IBAN and SSN; bob Reader without VIEW_UNREDACTED) | S | — | ★ |

**Demo script — Phase 10.**
1. `pnpm demo:phase10`; log in as `alice`; open "HR letter". Use **Redact → Find & redact** with "123-45-6789", and draw a box over the IBAN. Choose **Apply redactions**, reason "GDPR", and confirm.
2. Expected: progress, then the rendition switcher shows `Original | Redacted r1`.
3. Log in as `bob` and open the same document. Expected: only the redacted copy (black boxes); the Text view has no SSN; there is no "Original" option. The URL `…/content?original=true` returns 403.
4. As bob, search "123-45-6789". Expected: no results. As alice, the same search finds it.

---

### Phase 11 — Workflow approvals (~3 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T11.01 | CORE | `@dms/domain/workflow` (definition Zod schema, pure `step()`, JSONLogic conditions) | L | T1.01 | ★ |
| T11.02 | CORE | Definitions API (`/workflow-defs`, versions, enable/disable, validation) | M | T11.01 | ★ |
| T11.03 | CORE | Runtime: instances, effects in tx, auto-start rules on `document.filed`, lifecycle `in_workflow` | L | T11.02, T5.01 | ★ |
| T11.04 | CORE | Tasks API (list incl. group queues, get, claim/release, complete with outcome, comments, counts) | M | T11.03 | ★ |
| T11.05 | CORE | Parallel any-of / all-of, rejection loops | M | T11.03 | |
| T11.40 | UI | Task inbox S16 (views, SLA text and icon, live updates) | M | T11.04 | ★ |
| T11.41 | UI | Task detail S17 (embedded viewer, outcome forms, comments, history) | L | T11.04 | ★ |
| T11.42 | UI | Start workflow dialog S18 + Workflow tab S19 | S | T11.04 | ★ |
| T11.43 | UI | Admin Workflows A6 (list, enable/disable, read-only steps) | S | T11.02 | |
| T11.90 | CORE | `pnpm demo:phase11` (seeded `invoice-approval`: AP clerk → manager if amount > 1000) | S | — | ★ |

**Demo script — Phase 11.**
1. `pnpm demo:phase11`; log in as `alice` (AP clerk). Upload `invoices/acme-4800.pdf` (amount 4 800).
2. Expected: once filed, its status is **In workflow**. **Tasks → Mine** shows "Review invoice INV-4800". Open it, comment "ok", click **Approve**.
3. Log in as `maria`. **Tasks** shows "Manager approval INV-4800" with the document embedded. Choose **Reject**. Expected: a comment is required; enter it and submit.
4. As alice: the document is back to **Filed**, and the Workflow tab shows the history with outcomes. Restart the workflow; this time maria approves. Expected: status **Active**.

---

### Phase 12 — SLAs & notifications (~2 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T12.01 | CORE | SLA timers + escalation (remind, reassign, escalate) with injectable `Clock`; dev-only `POST /api/v1/dev/clock` | M | T11.03 | ★ |
| T12.02 | CORE | Notifications (`Notifier` port, email through Mailpit, in-app table, `/notifications`, read-all, settings) | M | T11.04 | ★ |
| T12.03 | CORE | Delegate, bulk complete, workflow grants (`acl_grant`) | M | T11.04 | ★ |
| T12.04 | CORE | Connector hook (`workflow.connector_requested` / `_replied`, `awaiting_external`) | S | T11.03 | |
| T12.40 | UI | Notification bell (unread count, mark all read, deep links) | S | T12.02 | ★ |
| T12.41 | UI | Claim, delegate, bulk approve | M | T12.03 | ★ |
| T12.90 | CORE | `pnpm demo:phase12` + `pnpm demo:clock +3d` | S | — | ★ |

**Demo script — Phase 12.**
1. `pnpm demo:phase12`; log in as `maria`. A task "Manager approval INV-5100" is due in 2 days.
2. Run `pnpm demo:clock +3d`. Expected: the task shows **Overdue → Escalated**, and the AP lead gets it.
3. Open Mailpit at http://localhost:8025. Expected: "Task escalated: INV-5100" email.
4. Click the **bell** in the app. Expected: unread notifications that link to the task. Choose **Mark all read**.
5. **Delegate…** a task to alice. Expected: it disappears from maria's inbox and appears in alice's; alice can open the document through the workflow grant, even though the folder is not shared with her.

---

### Phase 13 — Retention & legal holds (~2 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T13.01 | CORE | Retention schedules + resolution (document > folder > template) | M | T4.01 | ★ |
| T13.02 | CORE | Retention clock (`retention_start_at`, `disposition_due_at`, recompute job) | M | T13.01 | ★ |
| T13.03 | CORE | Declare record (`active → retained`, content freeze) | S | T13.02 | ★ |
| T13.04 | CORE | Legal holds (scope jsonb, `legal_hold_item`, `holds.reconcile`, guards on trash, purge and version operations) | M | T2.06 | ★ |
| T13.40 | UI | Admin Retention A7 (+ impact preview) | M | T13.01 | ★ |
| T13.41 | UI | Records tab S23 + "Legal hold" pills across lists; disabled actions with reasons | S | T13.04 | ★ |
| T13.42 | UI | Legal holds S22 (scope builder from folder or saved search, held items, release) | M | T13.04 | ★ |
| T13.90 | CORE | `pnpm demo:phase13` | S | — | ★ |

**Demo script — Phase 13.**
1. `pnpm demo:phase13`; log in as `rita`. Go to **Admin → Retention → New**: "INV-7Y", trigger "created", period 7 years, action destroy, approval required. Assign it to the Invoice template. Expected: an impact preview ("affects ~N documents").
2. Open an invoice → **Records** tab. Expected: schedule INV-7Y with a due date 7 years after creation. Choose **Declare record**. Expected: status **Retained**, and Check out and Edit are disabled with the reason "Record: content frozen".
3. **Records → Legal holds → New**: "Case 2026-17", scope folder Finance/Invoices 2026. Expected: a held-items count.
4. Log in as `alice` and try to delete a held document. Expected: Delete is disabled with "Under legal hold: Case 2026-17"; the API returns 409 `LEGAL_HOLD_ACTIVE`.

---

### Phase 14 — Disposition & audit explorer (~2 wks)

| ID | Stream | Step | Size | Depends on | ★ |
|---|---|---|---|---|---|
| T14.01 | CORE | Disposition sweep (singleton, dry run, per-run cap) → `disposition_batch` | M | T13.02 | ★ |
| T14.02 | CORE | Approve or reject; executor (`FOR UPDATE` hold re-check, purge versions, stub, certificate; no blob deletes) | L | T14.01 | ★ |
| T14.03 | CORE | `GET /audit/export` (202), `GET /audit/verify` | S | T2.07 | ★ |
| T14.20 | PIPE | GC honours holds and disposition (deletes after grace), with a demo override for the grace period | S | T9.25 | ★ |
| T14.40 | UI | Retention due S20 + disposition batches S21 (typed confirmation) | M | T14.02 | ★ |
| T14.41 | UI | Audit explorer A8 (filters, virtualized 1M rows, detail drawer, CSV export) | M | T14.03 | ★ |
| T14.90 | CORE | `pnpm demo:phase14` + `pnpm demo:clock +8y` | S | — | ★ |

**Demo script — Phase 14.**
1. `pnpm demo:phase14`, then `pnpm demo:clock +8y`; log in as `rita`. Go to **Records → Retention due**. Expected: invoices past due; held ones are listed as excluded with "Legal hold: Case 2026-17".
2. **Create disposition batch**, then **Approve**. Expected: you must type the batch ID. Then the batch moves to executing, then done.
3. Open a disposed document. Expected: a metadata stub (name, schedule, disposal date) and a **Certificate of destruction**; content is gone. Run `pnpm demo:gc --grace=0`. Expected: the blob is removed from MinIO, except for blobs shared with live documents.
4. Release the hold, then re-run the sweep. Expected: those documents now appear in the due list.
5. Log in as `audrey`. **Admin → Audit**: filter actor = rita, action = `document.disposed`; open the detail drawer; **Export CSV**. Expected: the file matches the filter, and **Verify chain** reports OK.

---

### Phase 15+ — Integrations & access (rolling slices, epic level)

Each slice is 1–3 weeks and ends with its own demo script, written when the slice is planned.

| Slice | Stream | Demo (user sees) | Read |
|---|---|---|---|
| 15 Lookups | PIPE | In the review workbench, the vendor ID resolves to the vendor name from a mock ERP REST service; a timeout routes to review | PIPE §5, §4 6.1–6.2 |
| 16 E-forms | PIPE + UI | Submit an expense form, which becomes a filed document with exact field values | PIPE §4 6.3 |
| 17 E-signature | PIPE + CORE | A workflow step sends an envelope to the vendor sandbox; the signed PDF comes back as a new version (Q-29) | PIPE §4 6.5; CORE §2 4.8 |
| 18 ERP / CRM | PIPE | Push "invoice registered", link a document to a CRM record (vendors per Q-29) | PIPE §4 6.6–6.7 |
| 19 Public portal | CORE + UI | Publish a redacted document and find it anonymously on the portal (Q-23) | CONC §4.1 Portal; UI §1.4 |
| 20 Mobile approvals | UI | Approve a task from a phone (PWA, Q-26) | UI §1.4 |
| 21 OpenSearch | CORE | Same search demo with `SEARCH_PROVIDER=opensearch` after a reindex (when Q-14 thresholds are hit) | CONC ADR-10; CORE §3.6 |
| 22 Webhooks | CORE | Subscribe an endpoint, receive `document.filed` | CONC §5 |


---

## 5. Top risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Contract churn across three parallel streams** (endpoints, events, `CoreIngestPort`, table ownership) | Decision log and ADRs. Phase 0 contract stubs. A committed `openapi.json` with `oasdiff` and Orval drift checks in CI. Event schemas in `@dms/contracts/events` with tests. Cross-stream review for any contract PR. |
| R2 | **ACL filtering performance** (many groups, many private ACLs, large readable sets) | Shared ACL objects, folder-level defaults in the UI, NOTIFY-invalidated caches. k6 at 100k docs in Phase 3 and 10M synthetic in Phase 5. RLS or a subquery join as fallback. |
| R3 | **Redaction leakage** (text layer, OCR text, search index and highlights, thumbnails, presigned originals) | Server-side burn with rasterize + re-OCR. `409 REDACTION_PENDING` instead of the original. Search uses redacted text for users without VIEW_UNREDACTED. Leak test suite with known secret strings, at API and e2e network level. |
| R4 | **Malicious files** exploiting parsers (PDF, TIFF, Office, email) | `scan` before any parser runs. Sandboxed sidecar and Gotenberg (no egress, non-root, read-only, caps). Zip-bomb and EICAR fixtures. Patched images through Dependabot. |
| R5 | **Audit volume** from read auditing | View dedupe, per-request list events, monthly partitions archived to object storage, sealer off the request path (D-11). Insert latency metric with an alert. |
| R6 | **OCR quality and throughput** (poor scans, handwriting, languages) that overloads the review queue | Cleanup stage, per-template confidence thresholds, `OcrEngine` port for a cloud engine (Q-18), horizontal sidecar replicas, page fan-out, early usability test of the workbench. |
| R7 | **Viewer complexity** (pdf.js vs images, coordinates, 200+ page documents) on the Phase 1/3 critical path | Images-only viewer first, pdf.js second. One geometry contract (D-19) tested in `viewer-core`. Fixed render presets. Lazy renditions. |
| R8 | **Workflow scope creep** (BPMN, designers, sagas) | Fixed v1 feature list (CORE §3.7). No designer. `WorkflowRuntime` port as the exit to Temporal. Records do not depend on the engine (D-24). |
| R9 | **Licensing**: MinIO AGPL and reduced community builds; Ghostscript (ocrmypdf) AGPL | Code only against the S3 API and test against a second S3 implementation. Ship no MinIO in product images. Q-07 decides commercial distribution, with a pdfium-only path or a commercial Ghostscript license as alternatives. |
| R10 | **Destroying held records or "destroyed" content that survives** (dedup, legal-hold race, GDPR erasure) | Disposition never deletes blobs. GC deletes after zero references plus grace and never under hold. Executor `FOR UPDATE` re-check. Race tests. Written records policy (Q-20/21). |

Other risks stay tracked in the sub-plans (CONC §8, CORE §6, PIPE §7, UI §6.2): folder moves on huge trees, pg-boss load on the primary DB, FTS multilingual limits, email edge cases, classification rule drift, i18n retrofit.

---

## 6. Consolidated open questions

Each question has a **default**, and work proceeds on it if the user does not answer. Sources show where each question was raised.

### 6.1 Blocks Phase 0/1

| Q | Question | Default | Source |
|---|---|---|---|
| Q-01 | Single organization per deployment, or multi-tenant SaaS? | **Single-tenant per deployment** (D-23). No `tenant_id`; dedup and audit chain per deployment. | CONC Q1, CORE 1, PIPE 4 |
| Q-02 | Production IdP (Entra ID, AD FS, Keycloak, other)? Group sync beyond the token `groups` claim (nested AD groups, > 200 groups, SCIM/LDAP)? | **Generic OIDC; Keycloak in dev** (can broker AD/SAML). Groups from the `groups` claim at login and refresh; SCIM added when a customer exceeds claim limits. | CONC Q4, CORE 5, PIPE 8, UI Q1 |
| Q-03 | Explicit deny ACL entries needed? | **No: allow-only in v1**, deny reserved (D-02). | CORE 2, CONC ADR-06 |
| Q-04 | Audit scope: per-document audit of list and search reads? Audit retention and tamper-evidence level? | **Per request** for lists and search (with result ids). Content views deduped per 30 min. Downloads always audited. Audit kept indefinitely, partitions archived after 24 months. Hash chain plus nightly anchor to an object-lock bucket. | CORE 3 |
| Q-05 | Check-out policy: may others edit metadata while a document is checked out? Default lock expiry? | **Yes** (ETag-guarded). Expiry **7 days**. Admin force-unlock with a reason. | CORE 9 |
| Q-06 | File types the viewer must support at launch? | **Phase 1:** PDF, TIFF, JPEG, PNG. **Phase 7:** Office, HTML and email (.eml/.msg) through a server-side PDF rendition. CAD and video out of scope. | UI Q6 |
| Q-07 | Is commercial distribution (shipping the software to customers) planned? This affects MinIO (AGPL) and Ghostscript (AGPL). | **No: internally operated or SaaS-hosted.** MinIO used for dev and test only. | PIPE 11, CONC ADR-21 |
| Q-08 | Versioning scheme: simple incrementing, or major/minor (draft vs published)? | **Incrementing `version_no` + optional label.** No major/minor flag in check-in. | CONC Q13, UI §3.2 |
| Q-09 | Browser support? | **Evergreen**: last 2 versions of Chrome, Edge, Firefox, Safari. | UI Q2 |
| Q-10 | Branding: keep the handoff look (IBM Plex, ink, zone colors) or apply a corporate brand? | **Handoff look**, tokens kept swappable. | UI Q4 |
| Q-11 | Document-level duplicate policy (same bytes already a document in scope)? | **Allow** (blob shared; `duplicateOf` recorded and shown). | PIPE 9 |
| Q-12 | Maximum single file size and expected batch size (sets upload and scan limits)? | **2 GB per file**, batches of 500 files. | PIPE 2, UI Q12 |

### 6.2 Needed before Phase 7 (capture & processing); ideally answered by Phase 4

| Q | Question | Default | Source |
|---|---|---|---|
| Q-13 | Languages of documents (OCR packs, FTS dictionaries) and UI? Any RTL (Arabic)? Handwriting? | **English + French**, no RTL at launch (logical CSS kept), no handwriting. FTS uses `simple` plus a per-document language config. | CONC Q5, CORE 4, PIPE 3, UI Q3 |
| Q-14 | Scale: documents now and at 5 years, pages per day, peak batch, users, concurrency. Confirm SLOs. | **10M docs, 50k pages/day, 500 concurrent users.** SLOs per CONC §6.3. | CONC Q2, PIPE 2, UI Q12 |
| Q-15 | Deployment target: which cloud, on-prem Kubernetes, or VM/compose? Observability backend? Is an on-prem filesystem volume needed? | **Kubernetes, cloud-agnostic**, S3-compatible storage only (no fs volumes), OTel to a Grafana stack. | CONC Q10, PIPE 1, CORE — |
| Q-16 | Mail platform for email import? | **Microsoft 365 through Graph** first, IMAP second. | PIPE 5 |
| Q-17 | Scanners and MFPs: brand, and do they push to SMB, SFTP, email or a vendor app? | **Watched S3 inbox prefix or SMB share**, with barcode separator sheets. | PIPE 6 |
| Q-18 | Is cloud OCR allowed (data leaves the system), or must OCR stay local? | **Local Tesseract (ocrmypdf)**, with a port for a cloud engine later. | CONC Q3, PIPE 1 |
| Q-19 | Workflow authoring: business admins in a UI, or developers in JSON or code? BPMN import? | **JSON definitions authored by developers and admins**; the admin UI is read-only plus enable/disable; no BPMN, no visual designer (D-24). | CONC Q7, CORE 8, UI Q9 |

### 6.3 Later (before Phases 11–15)

| Q | Question | Default | Source |
|---|---|---|---|
| Q-20 | Compliance regime (ISO 15489, DoD 5015.2, MoReq, SEC 17a-4, GDPR) and WORM (S3 Object Lock) for records? | **No WORM**: DB-enforced immutability. A lock-enabled archive volume can be added later as a new bucket. | CONC Q8, CORE 6, PIPE 10 |
| Q-21 | What survives disposition, and how is GDPR erasure handled against retention and holds? | **Metadata stub + audit + destruction certificate.** Hold and retention take precedence; erasure runs as an approved disposition. | CONC Q9, CORE 6 |
| Q-22 | Is SSE-KMS per volume enough, or are customer-managed keys or crypto-shredding required? | **SSE-KMS per volume**; no per-document keys. | CORE 7 |
| Q-23 | Does applying a redaction need an approval step? Which documents go to the public portal, and who publishes them? | **No approval** (audited, with confirmation). Portal shows only documents with an explicit publish flag, and only redacted renditions. | UI Q7, CONC Q12 |
| Q-24 | Task completion: undo grace period, or final immediately? | **Final**, with confirmation on destructive outcomes. | UI Q10 |
| Q-25 | Dark mode or a high-contrast theme in the first release? | **No** (semantic tokens keep it possible). | UI Q5 |
| Q-26 | Mobile: native (Expo) or a PWA of the task inbox? Mobile capture in the first mobile release? | **PWA first** for approvals; native only if push or camera on iOS proves necessary. | UI Q8 |
| Q-27 | Can the desktop client be dropped formally? | **Yes, web only.** Office add-ins after Phase 15+. | CONC Q14, UI Q11 |
| Q-28 | Public anonymous e-forms, or authenticated only? | **Authenticated only.** | PIPE 12 |
| Q-29 | E-signature, ERP and CRM vendors to integrate first? | **Generic REST/SQL lookups first**; vendors chosen when Phase 15+ slices are planned. | CONC Q15, PIPE 7 |

(Closed by the decision log, no longer open: query layer (D-01), queue (D-07), BFF vs SPA tokens (D-08).)
