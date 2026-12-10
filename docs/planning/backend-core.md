# Backend Core Platform Plan (Agent #1)

> **Superseded where it conflicts with [MASTER_PLAN.md](MASTER_PLAN.md) decision log (D-01, D-02, D-03, D-05, D-06, D-07, D-08, D-09, D-10, D-11, D-13, D-14, D-15, D-16, D-17, D-18, D-21, D-22, D-23 (reversed), D-24, D-25, D-27, D-29, D-31, D-32–D-39 multi-tenancy).** Read MASTER_PLAN.md first; delivery sequencing follows its Phase overview and §4; its §3.5 endpoint list and §3.4 event catalogue are canonical.

Status: draft for the chief agent to merge · Scope: README module 03 (core platform) plus backend work for build phases 1, 2, 4 and 5.
Source of truth: `design_handoff_dms_architecture/README.md`. The repo has no code yet; every path below is proposed.

**Out of scope (owned elsewhere):**
- Agent #2: capture, `ingest_job`, processing pipeline (OCR, classify, extract, QC), storage volumes, renditions/redaction burn-in, thumbnails, integrations.
- Conception agent: the canonical domain model and the API contract conventions (error format, pagination, naming, OpenAPI). This plan uses the README model and fits its names to theirs at merge.
- UI agent: web client and admin console.

Interface points are marked **[IF-#2]**, **[IF-UI]** and **[IF-CONC]**.

---

## 0. Key decisions (summary)

| Topic | Decision | Why |
|---|---|---|
| ORM / migrations | **Drizzle ORM + drizzle-kit** (SQL migrations checked into git). Use raw SQL through Drizzle's `sql` tag for CTEs, `tsvector`, `ltree` and RLS-style filters. | Schema is written in TS and types flow into services with no codegen step. It is SQL-first, so recursive CTEs, partial indexes, GIN, `ltree`, generated columns and partitioning work without fighting the ORM. Migrations are plain SQL, so we can hand-edit them (triggers, grants, partitions). Prisma is weaker on raw-SQL-heavy work and needs a separate engine. TypeORM's migrations and typing are less reliable. Kysely is a close second; Drizzle wins because the schema and the query builder share one source. |
| Validation / DTOs | Zod schemas in `packages/contracts`, used through `nestjs-zod`. OpenAPI is generated from them. | One schema serves runtime validation, TS types and OpenAPI, and the UI and SDK share it. **[IF-CONC]** confirm. |
| Background jobs | **pg-boss** (Postgres-backed queue and cron). | No Redis needed. Jobs can be enqueued in the same DB transaction as domain writes. It has cron, retries and singleton jobs. Fits the outbox relay, indexing, SLA timers and the disposition sweep. **[IF-#2]** agent #2 may pick BullMQ for heavy pipeline throughput; core code only depends on the `JobQueue` interface. |
| Workflow engine | **Build a small Postgres-backed state machine.** Defer Temporal. | See §3.7. |
| Search | `SearchProvider` interface. First implementation is Postgres FTS (`tsvector` + `pg_trgm`); OpenSearch comes later. | Required by the spec. |
| Auth | OIDC with Keycloak locally. The API is a resource server that validates JWTs through JWKS (`jose`). The UI uses Authorization Code + PKCE. | The API stays stateless. Swapping to Entra ID or AD FS is a config change. |
| Test runner | Vitest + `unplugin-swc` (Nest decorators), Supertest for e2e, Testcontainers for PG and MinIO. | Fast, ESM-friendly. |
| Monorepo tooling | pnpm workspaces + Turborepo (task caching), TS project references. | Fast CI and dependency-ordered builds. |

---

## 1. Module breakdown and folder layout

```
dms/
├─ apps/
│  ├─ api/                     NestJS HTTP API (all clients use it)
│  │  └─ src/
│  │     ├─ main.ts
│  │     ├─ app.module.ts
│  │     ├─ common/            filters, pipes, request context (CLS), pagination, ETag helpers
│  │     ├─ infra/             db.module (Drizzle + tx helper), jobs.module (pg-boss), config, health, logging (pino), otel
│  │     ├─ auth/              OIDC JWT strategy, principal resolver, JIT user provisioning, @CurrentPrincipal
│  │     ├─ identity/          users, groups, roles (admin: /users, /roles)
│  │     ├─ authz/             AclService, AclGuard, @RequireRights, query-filter helpers, acl admin endpoints
│  │     ├─ audit/             AuditService, AuditInterceptor, GET /audit, hash-chain verifier
│  │     ├─ outbox/            OutboxService (write in tx), relay worker, event registry
│  │     ├─ folders/           tree CRUD, move, children, path maintenance
│  │     ├─ documents/         document CRUD, status lifecycle, check-out/in, versions, pages (read side)
│  │     ├─ content/           upload sessions, BlobStore facade, download/stream with ACL, renditions read
│  │     ├─ metadata/          templates, template_fields, field values, validation engine
│  │     ├─ tags-links/        tags, document_tag, document_link
│  │     ├─ search/            SearchProvider interface, PgSearchProvider, indexer consumer, saved searches
│  │     ├─ annotations/       annotations, redaction requests (handed to #2 for burn-in)
│  │     ├─ workflow/          definitions, engine, instances, tasks, SLA timers, notifications port
│  │     ├─ records/           retention schedules, legal holds, disposition batches, sweep job
│  │     └─ admin/             thin admin aggregates (stats, reindex trigger)
│  └─ worker/                  Nest standalone app: same modules, no HTTP. Runs outbox relay, indexer,
│                              workflow timers, disposition sweep. Scaled separately from the API.
├─ packages/
│  ├─ db/                      Drizzle schema (one file per aggregate), migrations/, seed/, test fixtures factory
│  ├─ contracts/               Zod DTOs + event payload schemas + OpenAPI build   [IF-CONC owns conventions]
│  ├─ authz-core/              pure TS: Rights bitmask, effective-rights math, principal model (no Nest)
│  ├─ storage/                 BlobStore interface + S3 impl + in-memory fake          [IF-#2 volumes]
│  ├─ search-core/             SearchQuery AST, query parser (q-string → AST), provider interface
│  ├─ workflow-core/           definition schema (Zod), pure transition function, condition evaluator
│  ├─ events/                  domain event type names + versions (shared with #2's pipeline)
│  ├─ config/                  env schema (Zod) + loader
│  ├─ testing/                 Testcontainers setup, JWT test issuer, factories, Supertest helpers
│  ├─ eslint-config/, tsconfig/
├─ infra/
│  ├─ docker-compose.yml       (+ compose.opensearch.yml profile)
│  ├─ keycloak/realm-dms.json  realm, clients (dms-web, dms-api), test users and groups
│  └─ postgres/init.sql        extensions: pg_trgm, unaccent, ltree, pgcrypto
└─ .github/workflows/ci.yml
```

Rules:
- Each Nest module exposes a service API. Other modules never reach into another module's tables. The exception is read-only projections that go through `authz` filters.
- The "pure core" packages (`authz-core`, `workflow-core`, `search-core`) have no I/O and get heavy unit tests.
- Every mutating service method runs inside `Db.tx(async (tx) => …)`. Audit rows and outbox rows are written with the same `tx`.

---

## 2. Per-phase implementation plan

Sizes: **S** ≤ 1 day, **M** 2–3 days, **L** about a week. Each task lands with its tests.

### Phase 0 — Scaffold (prerequisite)
| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 0.1 | pnpm workspace, turbo, tsconfig refs, ESLint + Prettier, Vitest | S | `pnpm lint typecheck test build` is green on an empty app | CI run |
| 0.2 | docker-compose (PG, MinIO, Keycloak, Mailpit) + realm import + bucket init | S | `pnpm dev:up` brings everything up healthy; Keycloak login works for `alice/bob/admin` | compose healthcheck script |
| 0.3 | `apps/api` skeleton: config (Zod env), pino logging with request id, `/health` (db, s3, keycloak JWKS), OpenAPI at `/docs`, global error filter (problem+json **[IF-CONC]**) | S | `/health` reports each dependency's status | e2e smoke |
| 0.4 | `packages/db` with Drizzle, migration runner, `Db.tx` helper with CLS-propagated transaction | S | `pnpm db:migrate` is idempotent; `db:reset` + `db:seed` work | integration: migrate on a fresh container |
| 0.5 | `apps/worker` skeleton + pg-boss bootstrap | S | worker starts, registers a no-op cron | integration |

### Phase 1 — Foundation
| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 1.1 | **Auth**: JWT validation through JWKS (issuer, audience, exp, clock skew), map claims to `Principal {userId, groupIds, roleIds}`, JIT upsert of `user` on first call, sync groups from the `groups` claim | M | Requests without a valid token get 401. A first login creates the user. Group changes in Keycloak show up on the next token | unit: claim mapping. integration: test JWT issuer (local JWKS). e2e: one real Keycloak token in the compose job |
| 1.2 | **Identity admin**: users (list, deactivate), groups (mirror), roles (CRUD, system roles `admin`, `records-manager`, `auditor`), role assignments | M | Deactivated users get 403 even with a valid token. Only `admin` can manage roles | e2e permission matrix |
| 1.3 | **Audit log**: `audit_event` table partitioned monthly, append-only (DB grants + trigger that blocks UPDATE/DELETE), hash chain, `AuditService.record(tx, …)`, `AuditInterceptor`, `GET /audit?resource=&actor=&from=&to=` (auditor role) | M | Every mutating endpoint and every content read writes an event. UPDATE/DELETE on `audit_event` fails. `audit:verify` detects a tampered row | integration: tamper test. e2e: snapshot of the audit trail for a scripted scenario |
| 1.4 | **Outbox**: `outbox_event` table, `OutboxService.emit(tx, event)`, relay (pg-boss job + `LISTEN/NOTIFY` wake-up, `SKIP LOCKED` batch), dispatch to registered consumers, at-least-once delivery, dead-letter | M | An event is committed with its business row or not at all. A consumer that throws gets retried with backoff, then goes to the DLQ | integration: crash between commit and dispatch still delivers. Duplicate delivery is idempotent |
| 1.5 | **ACL model**: `acl`, `acl_entry (acl_id, principal_type, principal_id, rights int)`, rights bitmask in `authz-core`, effective-rights resolution, `AclGuard` + `@RequireRights`, `aclFilter(principal, rights)` SQL fragment | L | Design per §3.1. Listing never returns rows the caller cannot see. Direct GET on a forbidden id returns 404 (no existence leak) **[IF-CONC]** | unit: bitmask math, property-based inheritance (fast-check). integration: matrix of users × folders × rights |
| 1.6 | **Folders**: CRUD, `GET /folders/{id}/children` (folders + documents, paged, ACL-filtered), move (re-path subtree, re-point inherited `acl_id`), rename, soft delete (only if empty or with cascade flag), break/restore inheritance, ACL edit endpoints | L | Moving a 10k-node subtree takes under 2 s in one tx. Inheriting children follow the new parent's ACL. Explicit ACLs stay | integration: move and inheritance cases, path uniqueness per parent |
| 1.7 | **BlobStore** (`packages/storage`): `put(stream) → {key=sha256, size}`, `get`, `head`, `presignGet`, `createMultipartUpload/presignPart/complete`, `delete`. S3 implementation (MinIO) with SSE. Content-addressed keys `cas/ab/cd/<sha256>` | M | Uploading the same bytes twice stores one object. Downloads stream without buffering | integration against MinIO container. Contract tests shared with the in-memory fake |
| 1.8 | **Upload sessions** (`content`): `POST /uploads` → presigned multipart into `staging/`. `POST /uploads/{id}/complete` → server-side hash verify, promote to CAS, create `file_blob` row | M | Hash mismatch is rejected. Orphaned staging objects are expired by a bucket lifecycle rule (24 h) | integration |
| 1.9 | **Documents**: create (from upload id, into folder, optional template), get, list, rename, move, soft delete → `deleted` status, status lifecycle column, ETag/If-Match optimistic concurrency | M | ACL enforced on every route. Every action audited and emits `document.*` events | e2e CRUD + ACL |
| 1.10 | **Versions + check-out/in**: `document_version`, `version_file` (original blob + mime), `POST /checkout`, `/checkin` (new upload + comment → version n+1), `/cancel-checkout`, admin force-unlock, lock expiry | M | Design per §3.4. A concurrent checkout returns 409. Check-in by a non-holder returns 409/403. Originals are never overwritten | integration: race test (two parallel checkouts) |
| 1.11 | **Content read**: `GET /documents/{id}/content?version=` (302 to a short-TTL presigned URL, or streamed proxy, configurable), `GET /documents/{id}/pages/{n}` and `/text` reading `page` rows written by #2 **[IF-#2]**, version list | M | Each content read is ACL-checked and audited (`document.content.read`). Presigned TTL ≤ 60 s | e2e |
| 1.12 | Seed data: realm users, a folder tree, sample PDFs, roles, ACLs | S | `pnpm db:seed` gives a demo the UI can browse **[IF-UI]** | — |

Phase 1 exit: the UI can log in, browse the ACL-filtered tree, upload, view and version documents, and every action shows in `/audit`.

### Phase 2 — Metadata and search
| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 2.1 | **Templates**: `template`, `template_field` (type: text, number, decimal, date, datetime, bool, enum, user, lookup**[IF-#2]**; required, unique, regex, min/max, enum values, default). Templates are versioned (immutable once used; edits create a new template version) | M | Admin CRUD. A field that has values cannot be removed or have its type changed, except through a migration endpoint | unit: validator per type |
| 2.2 | **Field values**: `field_value (document_id, field_id, value_text, value_num, value_date, value_bool)` typed columns + per-type indexes. `PUT /documents/{id}/metadata` (whole-set, validated, ETag). Change template with mapping | M | Invalid values → 422 with field-level errors **[IF-CONC]**. Changes audited with a before/after diff | integration |
| 2.3 | **Tags and links**: `tag` (normalized, case-insensitive unique), `document_tag`, `document_link (from_id, to_id, type: related, attachment_of, supersedes, reply_to)`. Link visibility needs READ on both ends | S | Email attachments arrive as `attachment_of` links from #2 **[IF-#2]** | e2e |
| 2.4 | **Search projection + indexer**: `search_document` table (doc id, acl_id, folder path, status, template id, tsvector weighted A=name/tags, B=field text, C=OCR text, plus a `fields jsonb` copy and trigram on name). Indexer consumes `document.*`, `metadata.*`, `ocr.completed`**[IF-#2]**, `acl.changed` and rebuilds the row | L | The index updates within 5 s p95 of a commit (local). Admin `POST /admin/search/reindex` rebuilds everything idempotently | integration: event → indexed. Reindex parity |
| 2.5 | **Search query API**: `GET /search?q=&fields=&folder=&type=&tags=&from=&to=&sort=&cursor=` and `POST /search` (AST body). Query syntax: free text, `"phrase"`, `field:value`, ranges `amount:[100 TO 500]`, fuzzy `~`. Results ACL-filtered in SQL, highlights through `ts_headline` | L | Fuzzy name match through `pg_trgm` similarity. Folder scope includes the subtree. No result leaks unreadable docs, including through counts and facets | unit: parser. integration: relevance fixtures + ACL leak tests |
| 2.6 | **Saved searches**: `saved_search (owner, name, query_ast, shared_with acl_id)`, CRUD, run | S | A shared saved search runs with the *caller's* rights | e2e |
| 2.7 | `SearchProvider` contract test suite, so the OpenSearch adapter can plug in later | S | The PG provider passes the suite | contract tests |
| 2.8 | **Annotations**: `annotation (id, version_id, page_no, type: highlight, note, stamp, redaction; geometry jsonb in page-normalized coords; payload; author; created_at)`. CRUD on the current version. Redaction annotations need the `REDACT` right | M | Annotations are tied to a version (not carried across versions automatically). Edits audited | e2e |
| 2.9 | **Redaction (derived copy)**: `POST /documents/{id}/versions/{v}/redactions/apply` → `rendition` request (kind=`redacted`, status=pending) → event `redaction.requested` → #2 burns in and writes a new blob → `rendition.ready`. Content serving picks the redacted rendition for users without `VIEW_UNREDACTED` | M | The original blob is untouched (hash unchanged). If redactions exist and no ready rendition exists, a user without `VIEW_UNREDACTED` gets 409 "redaction pending", never the original. Text/OCR for that user comes from the redacted rendition's text | integration with a fake #2 worker |

(The plan skips phase 3, which belongs to agent #2. Core supplies `POST /documents` internal service methods, event contracts and `page` table ownership agreement **[IF-#2]**.)

### Phase 4 — Workflow
| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 4.1 | `workflow-core`: definition schema (Zod), pure `step(instance, event) → {newState, effects[]}`, condition evaluator (JSONLogic over document fields and variables) | L | Effects are data (createTask, completeInstance, setField, emitEvent, scheduleTimer, callConnector), so the engine is deterministic and replayable | unit: table-driven transitions, invalid definitions rejected |
| 4.2 | Definitions: `workflow_def (key, version, definition jsonb, active)`, publish/versioning, admin CRUD, validation (reachability, a terminal state exists) | M | Running instances keep their definition version | unit + e2e |
| 4.3 | Engine runtime: `workflow_instance (def_id, def_version, document_id, state, variables, status)`, `workflow_event` history, effect executor inside tx, start via `POST /workflows/{def}/start` and through rules (event triggers: e.g. `document.indexed` with template=Invoice) | L | Each transition and its effects commit atomically. Event handling is idempotent (dedup key) | integration |
| 4.4 | Tasks: `task (instance_id, step_key, assignee_type user/group/role, assignee_id, claimed_by, due_at, status, outcome, comment)`, `GET /tasks?assignee=me` (incl. group/role queues), claim/unclaim, `POST /tasks/{id}/complete {outcome, fields}`, delegate/reassign | M | Only an eligible assignee can complete. Completing a task advances the instance. While in workflow the document grants task assignees a temporary right (`workflow grant`, see §3.1) | e2e: approval flow invoice → manager → finance |
| 4.5 | Parallel / any-of / all-of approvals, rejection loops | M | All-of waits for every branch. Any-of cancels sibling tasks | unit + integration |
| 4.6 | SLAs and escalation: per-step `due` (ISO 8601 duration, business calendar later), pg-boss timers, actions: remind, reassign, escalate to manager/role, auto-outcome | M | Timers are cancelled when a task completes. Timers that fire late still behave correctly | integration with a fake clock |
| 4.7 | Notifications port: `Notifier` interface. Email (Mailpit locally) + in-app `notification` table for the UI bell **[IF-UI]**. Mobile push later | S | Task assigned or escalated → notification | integration |
| 4.8 | Connector hook: the `callConnector` effect publishes `workflow.connector.requested`; #2's integrations (e-signature, ERP) reply with an event **[IF-#2]** | S | The instance waits in the `awaiting_external` state and resumes on the reply | integration with a fake connector |

### Phase 5 — Records management
| # | Task | Size | Acceptance criteria | Tests |
|---|---|---|---|---|
| 5.1 | `retention_schedule (code, name, trigger_event: created, declared_record, workflow_completed, field_date, closed; trigger_field_id; period ISO 8601; action: destroy, review, transfer; requires_approval)`, assignment by template, by folder (inherited) or per document | M | Every document resolves to 0 or 1 effective schedule (rule: document > folder > template). Changes audited | unit: resolution |
| 5.2 | Retention clock: on the trigger event, set `document.retention_started_at` and `disposition_due_at`. Recompute when the schedule changes (batch job) | M | `GET /retention/due?before=` lists due documents (records-manager) | integration with a fake clock |
| 5.3 | Declare as record: `POST /documents/{id}/declare-record` → status `record`. The document becomes immutable (no new versions, no metadata edits except records fields, no delete) | S | Guards enforce immutability on every mutating path | e2e |
| 5.4 | Legal holds: `legal_hold (id, name, reason, status, created_by)`, `legal_hold_item (hold_id, scope_type: document, folder, saved_search, document_id/folder_id/query)`. A materialized `document_hold (document_id, hold_id)` is kept current by events. `document.legal_hold` is a derived bool | M | A held document cannot be deleted, disposed or purged, and its versions cannot be removed. Releasing a hold re-evaluates | integration: hold on a folder covers documents added later |
| 5.5 | Disposition sweep job (daily cron, singleton): due & not held & not in an active workflow → `disposition_batch` + items. If `requires_approval`, start the `disposition-approval` workflow (Phase 4). Otherwise mark it approved | M | Re-runs never duplicate items. Held documents are skipped and the reason is logged | integration |
| 5.6 | Disposition executor: for destroy, delete the version blobs whose sha256 no other live version references (ref check in SQL), delete renditions and annotations, tombstone the document (keep id, name hash, schedule, disposition date), remove it from the index, write a `disposition_certificate`. For transfer, export package (later). For review, create a task | L | Audit trail kept forever (audit is never disposed). A blob shared with a non-disposed document survives | integration: shared-blob case, crash mid-batch resumes |

---

## 3. Key technical designs

### 3.1 ACL enforcement
**Model.**
- `Rights` bitmask: `VIEW_META=1, READ_CONTENT=2, ANNOTATE=4, WRITE=8, DELETE=16, CREATE_CHILD=32, MANAGE_ACL=64, VIEW_UNREDACTED=128, REDACT=256, MANAGE_RECORDS=512`.
- Principals: user, group (from IdP), role.
- Allow-only in v1. Deny entries are an open question.

**Shared ACL ids (copy-on-break).**
- `folder.acl_id` and `document.acl_id` always hold the *effective* ACL id, plus `inherits bool`.
- An inheriting child shares its parent's `acl_id`.
- Breaking inheritance clones the parent ACL to a new id, which the user then edits.
- Moving a subtree or editing ACL entries updates `acl_id` on inheriting descendants with one `UPDATE … WHERE path <@ :subtree AND inherits` (`ltree` path).
- Reads never walk the tree. The rights check is one indexed lookup:
  ```sql
  -- effective rights of principal set P on acl A
  SELECT bit_or(rights) FROM acl_entry WHERE acl_id = :A AND (principal_type, principal_id) IN (:P)
  ```

**Guard (single resource).**
- `@RequireRights(Rights.READ_CONTENT, { resource: 'document', param: 'id' })`.
- `AclGuard` loads `acl_id` and status, computes rights, and caches per request in CLS.
- Missing rights → 404 if the caller has no `VIEW_META`, otherwise 403.
- System roles (`admin`, `records-manager`, `auditor`) get scoped bypasses defined in `authz-core`, not ad hoc.

**Query filtering (lists, search, children, counts).**
- `aclFilter(principal, Rights.VIEW_META)` returns a Drizzle `sql` fragment: `acl_id IN (SELECT acl_id FROM acl_entry WHERE principal IN (...) AND rights & :r = :r)`.
- The fragment is mandatory: repository list methods take a `Principal` argument and have no unfiltered overload. A lint rule and a review checklist back this up.
- Option for later: Postgres RLS with `SET LOCAL app.principals` as defense in depth. Plan it in Phase 1 hardening and decide after perf tests (open question).

**Other rules.**
- Workflow grants: tasks add a transient `acl_grant (document_id, principal, rights, source=task_id, expires)` checked as a union. It is removed when the task closes.
- Every effective-rights change emits `acl.changed {aclId}`, and the indexer refreshes `acl_id` in `search_document`.

### 3.2 Audit interceptor
- `AuditInterceptor` (global) records the HTTP-level action for every route marked `@Audited('document.read')`. Unmarked mutating routes fail a CI check (a test reflects over all routes).
- Domain-level detail (before/after diff, versions) is written by services via `AuditService.record(tx, {...})` in the **same transaction**. If the tx rolls back, there is no audit row. Denied attempts (403/404 from the guard) are recorded in a separate short tx with `outcome=denied`.
- Row: `id, at, actor_id, actor_ip, user_agent, request_id, action, resource_type, resource_id, outcome, details jsonb, prev_hash, hash`. Partitioned by month.
- The hash chain is computed by a `BEFORE INSERT` trigger serialized on a per-partition advisory lock. To avoid hot-row contention, chain per day bucket (or per minute shard), and a nightly job anchors daily root hashes. Risk noted in §6.
- Immutability: the app DB role has only `INSERT, SELECT` on `audit_event`, and a trigger rejects UPDATE/DELETE. Archival exports old partitions to S3 with object lock (WORM).
- Read volume: content reads are audited. Metadata list reads are audited as one event per request (query + count), not per row.

### 3.3 Outbox pattern
- `outbox_event (id bigserial, event_id uuid, type, aggregate_type, aggregate_id, payload jsonb, occurred_at, published_at null, attempts)`.
- Producers call `outbox.emit(tx, evt)`. An AFTER INSERT trigger runs `pg_notify('outbox')`.
- The relay (worker) wakes on NOTIFY or a 1 s poll and claims a batch with `SELECT … WHERE published_at IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 200`. For each consumer subscription it enqueues a pg-boss job (`singletonKey = event_id:consumer`), then sets `published_at`.
- Consumers are idempotent. They keep `consumer_offset`/`processed_event (consumer, event_id)` for dedup when needed.
- Ordering: ordered per aggregate by using `aggregate_id` as the pg-boss job group key where it matters (indexer: last-write-wins by reading current state, so order is irrelevant).
- Event envelope `{eventId, type, version, occurredAt, actor, aggregate, payload}` is defined in `packages/events` **[IF-#2][IF-CONC]**. #2's pipeline consumes `document.version.created` and produces `ocr.completed`, `classification.completed`, `rendition.ready` and so on through the same outbox (or calls core services directly when in-process).
- Retention: published rows are pruned after 7 days.

### 3.4 Check-out locking
- Columns on `document`: `checked_out_by, checked_out_at, checkout_expires_at, lock_version int`.
- `checkout`: `UPDATE document SET checked_out_by=:u … WHERE id=:id AND (checked_out_by IS NULL OR checkout_expires_at < now()) RETURNING *`. Zero rows → 409 with the holder's info. Atomic, no advisory locks needed.
- While checked out, only the holder can upload a new version or edit content. Metadata edits by others are allowed but guarded by ETag (configurable).
- `checkin`: requires the holder and an upload id. In one tx it creates version n+1, moves `current_version_id`, clears the lock, emits `document.version.created`, and audits.
- `cancel-checkout` is available to the holder. `force-unlock` needs `MANAGE_ACL` or admin and is audited with a reason.
- Default expiry is 7 days (config), so abandoned locks clear.
- Optimistic concurrency for everything else: `ETag: W/"<lock_version>"`, `If-Match` required on PUT/PATCH (428 if missing).

### 3.5 Version and blob handling
- `file_blob (sha256 pk, size, mime, volume_id, storage_key, created_at, encryption)`: content-addressed, deduplicated, immutable.
- `document_version (id, document_id, version_no, blob_sha256, original_filename, checked_in_by, created_at, comment, status)`. Unique `(document_id, version_no)`.
- `page` rows (per version) and `rendition (version_id, kind: redacted, pdf, thumbnail, preview; blob_sha256, status)` are written by #2 **[IF-#2]**. Core reads them and owns the ACL on them.
- Upload flow: presigned multipart to `staging/<uploadId>`, then complete. The server computes sha256 while copying into `cas/…`. Already present → just drop staging. For large files, hash in the worker and return 202 + poll (threshold configurable).
- Volumes: `BlobStore` is resolved per `volume_id` through a `VolumeRegistry` owned by #2 **[IF-#2]**. Core only calls `storage.forVolume(id)` and the default volume.
- Encryption at rest: S3 SSE (SSE-S3 locally, SSE-KMS in prod) + PG disk encryption. TLS on all hops. Crypto-shredding (per-document data keys) is an open question.
- Deletion: blobs are deleted only by the disposition executor or a GC job that checks there are zero references across `document_version` and `rendition`.

### 3.6 Search abstraction
```ts
interface SearchProvider {
  upsert(doc: SearchDocProjection): Promise<void>;
  remove(documentId: string): Promise<void>;
  updateAcl(aclId: string, documentIds?: string[]): Promise<void>;
  query(q: SearchQueryAst, ctx: { aclIds: string[] | 'all'; folderPath?: string; page: Cursor }): Promise<SearchResult>;
  reindexAll(stream: AsyncIterable<SearchDocProjection>): Promise<void>;
}
```
- `SearchDocProjection` is built by core (`SearchProjectionBuilder`) from the DB: name, tags, field values (typed), OCR text (from `page.text` blobs or the `document_text` table **[IF-#2]**), folder path, acl_id, status, dates.
- The provider never reads core tables, so OpenSearch can replace it.
- ACL: the caller's readable `acl_id` set is computed once per request (cached briefly). Usually small. If it gets large, PG uses the subquery join instead. OpenSearch would use a `terms` filter on `acl_id`.
- PG implementation:
  - `search_document.tsv` built with `setweight(to_tsvector(cfg, …))` and the `simple` + language config (**open question: languages**). GIN on `tsv`, GIN trigram on `name`, btree on fields via `field_value` joins.
  - Ranking: `ts_rank_cd`, plus a trigram similarity boost for fuzzy queries.
  - Large OCR text is capped at a configured size (e.g. 1 MB) in the tsvector. A note goes in the result if text was truncated.
- Field search runs against `field_value` typed columns (exact, range) joined to the FTS result.

### 3.7 Workflow engine: build vs Temporal
**Recommendation: build a simple Postgres-backed engine now.**
- Needs: approvals, routing, rules, SLAs and escalation, waiting for external events. That is a finite state machine with human tasks and timers.
- A JSON definition plus a pure transition function, pg-boss timers, and the outbox for side effects covers it in about 3 weeks.
- It keeps workflow state in the same DB transaction as document state (atomic "approve → set status → emit event"), which Temporal cannot give us.
- Temporal would add a cluster (server + its DB + workers), a programming model the admin-defined workflows don't fit (definitions are data edited in an admin UI, not code), and more operational load.

**Definition shape (sketch).**
```json
{ "key":"invoice-approval","start":"review",
  "states":{
    "review":{"type":"task","assignee":{"role":"ap-clerk"},"sla":"P2D","escalate":{"to":{"role":"ap-lead"}},
              "outcomes":{"approve":"manager","reject":"rejected"}},
    "manager":{"type":"task","assignee":{"expr":"doc.fields.cost_center_owner"},"when":"doc.fields.amount > 1000",
               "else":"posted","outcomes":{"approve":"post","reject":"review"}},
    "post":{"type":"service","connector":"erp.postInvoice","next":"posted"},
    "posted":{"type":"end","effects":[{"setStatus":"active"}]},
    "rejected":{"type":"end"} } }
```

**Revisit Temporal (or similar) if** we need long multi-system sagas with compensation, very high instance volume, or code-defined workflows from integrators. The engine sits behind `WorkflowRuntime` so it can be swapped.

### 3.8 Retention and disposition scheduler
- pg-boss cron jobs in the worker, all `singleton` so they are safe across replicas:
  - `retention.recompute` (on schedule change, batched in 1k rows)
  - `retention.sweep` (daily 02:00, config)
  - `disposition.execute` (picks approved batches)
  - `holds.reconcile` (hourly, recomputes `document_hold` for folder and saved-search scopes)
- Lifecycle for each document: `due → candidate (batch item) → approved | rejected (extend period) → executed | failed`. Every transition is audited.
- Safety:
  - Execution re-checks `legal_hold` and `in_workflow` *at execution time*, inside the tx with `SELECT … FOR UPDATE` on the document.
  - Dry-run mode is supported.
  - A per-run cap limits the documents processed (config) to bound the blast radius.
- Disposition approval reuses the workflow engine (`disposition-approval` definition seeded).
- Time comes from an injectable `Clock` so tests can fast-forward.

---

## 4. Dev environment and CI

**docker-compose (`infra/docker-compose.yml`):**
| Service | Image | Notes |
|---|---|---|
| postgres | `postgres:16` | init: `pg_trgm, unaccent, ltree, pgcrypto`. Separate DBs: `dms`, `keycloak`, `dms_test` |
| minio | `minio/minio` + `minio/mc` init | buckets `dms-content` (versioning on, SSE), `dms-staging` (24 h lifecycle), `dms-audit-archive` (object lock) |
| keycloak | `quay.io/keycloak/keycloak` (dev mode, `--import-realm`) | realm `dms`. Clients `dms-web` (public, PKCE), `dms-api` (bearer-only). Users `admin`, `alice` (finance), `bob` (hr), `rita` (records-manager), `audrey` (auditor). `groups` claim mapper |
| mailpit | `axllent/mailpit` | notification emails |
| opensearch (profile `search`) | `opensearchproject/opensearch` | off by default |

API and worker run on the host via `pnpm dev` (watch mode) for fast reload. A `compose --profile app` runs them containerized.

**Scripts:** `dev:up`, `dev:down`, `db:generate` (drizzle-kit), `db:migrate`, `db:reset`, `db:seed`, `test`, `test:int`, `test:e2e`, `lint`, `typecheck`, `openapi:build`.

**Migrations:**
- drizzle-kit generates SQL from the schema. Hand-written SQL migrations hold triggers, grants, partitions and extensions.
- Migrations are forward-only in prod. Down scripts exist for dev only.
- The API runs `migrate` on startup in dev only. In prod a separate migration job runs before deploy.

**Seed:** idempotent TS seed with demo folder tree, templates (Invoice, Contract, HR file), ACLs per department, sample PDFs uploaded to MinIO, one workflow definition, two retention schedules, one legal hold.

**CI (GitHub Actions, `ci.yml`):**
1. `pnpm install --frozen-lockfile`, turbo cache.
2. Parallel: `lint` (ESLint + Prettier check), `typecheck` (`tsc -b`), `test` (unit).
3. `migrations-check`: apply all migrations to an empty PG, run `drizzle-kit check`, and fail if the schema and migrations drift.
4. `test:int`: Testcontainers (PG, MinIO) on the Ubuntu runner with Docker.
5. `test:e2e`: boots API + worker against containers and a test JWT issuer. The nightly job also runs the real-Keycloak flow.
6. `openapi:build` + diff against the committed `openapi.json`. Breaking changes need a label **[IF-CONC][IF-UI]**.
7. Docker image build (api, worker). Pushed on main only (later).
Also: Dependabot, `pnpm audit` (non-blocking at first), CodeQL.

---

## 5. Testing strategy

| Layer | Tool | What |
|---|---|---|
| Unit | Vitest | `authz-core` (rights math, inheritance via fast-check property tests), `workflow-core` (table-driven transitions, definition validation), `search-core` (query parser), retention date math, template validators. Target ≥ 90% line coverage on core packages |
| Integration | Vitest + Testcontainers (PG, MinIO), one container per worker, a DB per test file through template-database cloning (fast) | Repositories with ACL filters, migrations, outbox relay (crash/dup), check-out races, blob dedupe, indexer, retention sweep with fake `Clock`, audit tamper detection |
| API e2e | Supertest against the full Nest app + containers, test JWT issuer (`jose` local keypair served as JWKS) | Scenario suites per phase: "upload → version → checkout → checkin", "ACL matrix" (generated: users × resources × endpoints → expected status), "invoice approval with escalation", "hold blocks disposition" |
| Security regression | e2e | ID enumeration (404 not 403), presigned URL TTL, search/count leaks, unredacted content never served to users without the right, audit present for every audited route (reflection test) |
| Contract | shared suites | `BlobStore` (S3 vs fake), `SearchProvider` (PG vs future OpenSearch), event schemas (Zod) consumed by #2 |
| Perf smoke (nightly) | k6 or autocannon | 100k docs seeded: children listing p95 < 200 ms, search p95 < 500 ms, subtree move 10k < 2 s |

The real Keycloak runs only in a nightly smoke so that per-PR CI stays fast and deterministic.

---

## 6. Risks

1. **Audit write volume and hash-chain contention.** Auditing every read can dominate DB writes. Mitigations: monthly partitions, per-request (not per-row) list auditing, sharded chain plus a daily anchor, and archiving to WORM S3.
2. **ACL filter performance in search.** A user may belong to many groups, which grows the readable acl_id set. Mitigations: shared ACL ids keep the number of distinct ACLs small, and we measure early with 100k+ docs. RLS is a fallback or extra layer.
3. **Owner of `page`, `rendition` and OCR text tables is ambiguous between core and #2.** We must agree who writes which table and which events are emitted before Phase 1.11 and Phase 2.4.
4. **Redaction leak paths:** OCR text, search highlights, thumbnails and the original download must all respect `VIEW_UNREDACTED`. Mitigation: a dedicated test suite. The search highlight for a redacted document uses the redacted text index or no highlight.
5. **Dedupe vs disposition.** Content-addressed blobs shared across documents need a reference check before deletion. Crypto-shredding is harder with dedupe (per-tenant or per-document keys break dedupe).
6. **Home-grown workflow scope creep** (BPMN-like asks). Mitigation: keep the definition schema small and versioned, and keep Temporal as the exit path behind `WorkflowRuntime`.
7. **Postgres FTS limits:** multilingual stemming, fuzzy search on large OCR text, relevance quality. Mitigations: keep the provider interface strict, and make OpenSearch a Phase 2b option.
8. **Folder moves on deep or large trees** lock many rows. Mitigation: `ltree` + a batched update, and a move job for very large subtrees.
9. **pg-boss vs BullMQ split with agent #2** would mean two queue systems. Agree on one early.

---

## 7. Open questions for the user

1. **Tenancy:** single organization, or multi-tenant (SaaS)? This affects every table key, the ACL model and encryption keys.
2. **Deny ACEs:** are explicit deny entries needed (Windows-style), or is allow-only with inheritance break enough?
3. **Audit scope:** must *metadata* reads (lists, search results) be audited per document, or is per-request enough? What audit retention period and tamper-evidence level is required (hash chain vs external WORM)?
4. **Languages** for full-text (stemming), e.g. English only, or also French or Arabic? Is there an expected corpus size (docs, OCR volume) to size the PG FTS vs OpenSearch decision?
5. **IdP in production:** Entra ID, AD FS or Keycloak? Do we need group sync beyond the token `groups` claim (nested AD groups, more than about 200 groups)?
6. **Records compliance target** (DoD 5015.2, MoReq, ISO 15489, or none)? Does disposition require certificates or export (transfer) to an archive?
7. **Encryption:** is SSE-KMS enough, or are customer-managed keys or crypto-shredding required?
8. **Workflow authoring:** will business admins author workflows in a UI (favoring the JSON definition), or will developers write them (favoring code/Temporal)? Is BPMN import required?
9. **Check-out policy:** may others edit metadata while a document is checked out? What should the default lock expiry be?
10. **Job queue:** OK to standardize on pg-boss across core and the pipeline (no Redis), or does agent #2 need BullMQ/Redis anyway?
