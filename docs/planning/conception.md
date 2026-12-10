# DMS — Conception (Solution Architecture & Domain Design)

> **Superseded where it conflicts with [MASTER_PLAN.md](MASTER_PLAN.md) decision log (D-02, D-03, D-23 (reversed), D-04, D-05, D-06, D-09, D-10, D-11, D-12, D-13, D-15, D-17, D-18, D-19, D-20, D-24, D-25, D-28, D-31, D-32–D-39 multi-tenancy).** Read MASTER_PLAN.md first; delivery sequencing follows its Phase overview and §4; its §3.5 endpoint list and §3.4 event catalogue are canonical.

Status: draft for merge by chief agent · Date: 2026-12-09 · Source of scope: `design_handoff_dms_architecture/README.md`

Fixed inputs (shared decisions): TypeScript monorepo (pnpm workspaces), NestJS API, PostgreSQL metadata, S3-compatible object storage (MinIO locally), Postgres FTS first / OpenSearch later behind an interface, queue-driven pipeline, React web client, OIDC.

Conventions used below: `uuid` = UUIDv7 (time-ordered, generated app-side); `ts` = `timestamptz`; all tables have `created_at ts not null default now()`. "P1..P6" = build phases from the README (P1 Foundation, P2 Metadata & search, P3 Capture & processing, P4 Workflow, P5 Records, P6 Access & integrations).

---

## 1. Bounded contexts and monorepo layout

### 1.1 Bounded contexts

| # | Context | Owns (aggregates / tables) | Depends on | Phase |
|---|---------|----------------------------|-----------|-------|
| C1 | **Identity & Access (IAM)** | user, group, group_member, role, user_role, acl, acl_entry; rights evaluation | OIDC IdP | P1 |
| C2 | **Audit** | audit_event (append-only, hash-chained) | — (everyone writes to it) | P1 |
| C3 | **Repository** | folder, document, document_version, document_lock, document_link | IAM, Content, Audit | P1 |
| C4 | **Content** | volume, file_blob, page, rendition, upload; blob store adapter; GC | Object storage | P1 |
| C5 | **Metadata** | template, template_field, field_value, tag, document_tag | Repository | P2 |
| C6 | **Search** | search projections (`search_document`, `search_page`), saved_search; `SearchProvider` port | Outbox events, IAM (acl ids) | P2 |
| C7 | **Capture (Ingest)** | ingest_job, ingest_item, idempotency_key; connectors (watched folder, email, forms, bulk CSV) | Content, Repository | P1 (minimal), P3 |
| C8 | **Processing pipeline** | ingest_stage_run, review_item; stages (scan, cleanup, OCR, classify, extract, validate) | Content, Metadata, queue | P3 |
| C9 | **Annotation & Redaction** | annotation; produces `redacted` renditions | Content, IAM | P2/P3 (annotations), P3 (redaction) |
| C10 | **Workflow** | workflow_def, workflow_instance, task, task_event; SLA timers | Repository, IAM, Notifications | P4 |
| C11 | **Records Management** | retention_schedule, legal_hold, legal_hold_item, disposition_batch, disposition_item | Repository, Content, Audit | P5 |
| C12 | **Notifications** | notification, delivery (email/in-app/push) | outbox | P4 |
| C13 | **Integrations** | connector configs, external refs (ERP/CRM/e-sign), webhooks | API, workflow | P6 |

Rules: a context only writes its own tables. Cross-context reads go through the owning module's service (in-process) or through events. The document **status** column is owned by Repository, but transitions are requested by Capture/Processing/Workflow/Records through `DocumentLifecycleService` (single place that enforces the state machine in section 3).

### 1.2 Monorepo layout

```
dms/
  apps/
    api/            NestJS HTTP API (all clients use it). One Nest module per context C1–C13.
    worker/         NestJS standalone app: pipeline stages, outbox relay, search indexer,
                    SLA/retention schedulers, email poller. Same codebase modules, different entrypoint.
    web/            React (Vite) SPA: browse, viewer, search, review queue, tasks, admin console (/admin routes).
    portal/         (P6) public read-only portal; separate deploy, separate OIDC client, read-only API scope.
  packages/
    domain/         Pure TS, no I/O: lifecycle state machine, Rights bitmask, ACL evaluation,
                    retention date math, event type definitions. 100% unit-tested. Shared by api/worker/web.
    contracts/      OpenAPI 3.1 spec (source of truth) + generated types + zod schemas for DTOs.
    sdk/            Generated TS client from contracts (used by web, portal, add-ins, tests).
    db/             Schema, migrations (plain SQL, forward-only), query layer, RLS/trigger definitions, seeders.
    storage/        BlobStore port + S3 adapter (MinIO/AWS/other), content addressing, presigning.
    search/         SearchProvider port + PostgresSearchProvider (P2) + OpenSearchProvider (later).
    queue/          Queue port + adapter (pg-boss proposed, see ADR-07), job envelope with trace context.
    events/         Outbox writer, relay, consumer base class (idempotent handler, dedupe table).
    auth/           OIDC token validation, principal resolution, Nest guards/decorators (@Requires(Right.X)).
    observability/  OpenTelemetry setup, pino logger, metrics helpers.
    ui/             React design system (tokens from README), shared components (viewer, tree, tables).
    config/         Typed env config (zod), shared tsconfig/eslint/prettier presets.
  tools/            dev scripts, docker-compose (postgres, minio, keycloak, mailpit), load test scripts.
  docs/             planning/, adr/, api/.
```

Naming: package scope `@dms/<name>`. Add one more package, **`packages/core`**: a Nest library holding all context modules (services, repositories, event handlers), one folder per context (`packages/core/src/<context>/`). `apps/api` adds only HTTP controllers/guards on top; `apps/worker` adds only job processors and schedulers. Split `core` into per-context packages later only if build times or team boundaries demand it.

---

## 2. Domain and data model

### 2.1 Identity & access

```sql
user        (id uuid pk, oidc_issuer text, oidc_subject text, email citext, display_name text,
             status text check (status in ('active','disabled')), last_login_at ts,
             unique (oidc_issuer, oidc_subject))
"group"     (id uuid pk, external_id text unique null, name text unique, source text check (source in ('local','idp','scim')))
group_member(group_id uuid fk, user_id uuid fk, pk (group_id, user_id))
role        (id uuid pk, key text unique, name text, permissions text[] not null)   -- system permissions, e.g. 'admin.users','records.legal_hold','audit.read'
user_role   (user_id, role_id, pk(user_id, role_id))
acl         (id uuid pk, name text null,            -- named = reusable ACL template; null = private to one resource
             owner_type text null, owner_id uuid null)
acl_entry   (acl_id uuid fk on delete cascade, principal_type text check (principal_type in ('user','group','role','everyone')),
             principal_id uuid null, allow_mask int4 not null default 0, deny_mask int4 not null default 0,
             pk (acl_id, principal_type, principal_id))
-- idx: acl_entry(principal_type, principal_id) include (acl_id, allow_mask, deny_mask)
```

**Rights bitmask** (`int4`, defined once in `packages/domain/rights.ts`):

| Bit | Value | Right | Notes |
|---|---|---|---|
| 0 | 1 | READ_META | see in listings/search, read metadata |
| 1 | 2 | READ_CONTENT | view pages/text in viewer |
| 2 | 4 | DOWNLOAD | download original/export |
| 3 | 8 | ANNOTATE | create/edit own annotations |
| 4 | 16 | EDIT_META | change name, metadata, tags, links |
| 5 | 32 | EDIT_CONTENT | checkout/checkin (new versions) |
| 6 | 64 | CREATE | create children in a folder (docs/subfolders) |
| 7 | 128 | DELETE | move to trash |
| 8 | 256 | MANAGE_ACL | change ACL / break inheritance |
| 9 | 512 | VIEW_UNREDACTED | see original when a redacted rendition exists |
| 10 | 1024 | REDACT | create redactions |
| 11 | 2048 | START_WORKFLOW | start a workflow on the document |
| 12 | 4096 | MANAGE_RECORDS | declare record, set retention schedule |

Presets (UI only): Viewer = 3, Reader = 7, Contributor = 7|8|16|32|64|2048, Editor = Contributor|128|1024, Owner = all bits.

**ACL resolution (inheritance):**
- Every `folder` and `document` has `acl_id uuid not null` (the *effective* ACL, denormalized) and `acl_inherited bool not null`.
- Inherited resources point at the same `acl_id` as their parent. "Break inheritance" = copy the parent ACL into a new private `acl`, set `acl_inherited=false`. "Restore inheritance" = set `acl_id` back to the parent's.
- Changing the *entries* of an ACL never touches resources (all sharers see the change at once; no reindex). Changing *which* ACL a subtree points to (break/restore/move to another folder) updates `acl_id` for all inherited descendants via `folder.path` (ltree) — in-transaction up to N=10k rows, otherwise a background job with the subtree locked against further ACL ops; emits `acl.reassigned` so Search re-projects `acl_id`.
- Effective rights for user `u` on resource `r`:
  1. `P(u)` = {user u} ∪ groups(u) ∪ roles(u) ∪ {everyone} (resolved once per request, cached ≤60 s).
  2. `base = OR(allow_mask) & ~OR(deny_mask)` over entries of `r.acl_id` matching `P(u)`. Deny wins.
  3. Overlays (in `packages/domain`, applied after ACL): record status `retained`/`disposition_pending` strips EDIT_CONTENT, EDIT_META (except records fields), DELETE; active legal hold strips DELETE; `disposed` leaves READ_META only; lock held by another user strips EDIT_CONTENT; `captured/processing/review` documents are visible only to the uploader, review-queue role and admins.
  4. System roles do **not** bypass ACLs for content. Admin "break-glass" read requires a reason and emits a high-severity audit event.
- **List/search filtering** never post-filters: compute `readable_acl_ids(u)` = ACLs where `base & READ_META != 0` (one indexed query on `acl_entry`), cached per user, invalidated on `acl.changed`/membership events; queries add `where acl_id = any($readable)`. The same `acl_id` is stored in the search index (works identically in OpenSearch as a terms filter). Shared/named ACLs keep this set small; private ACLs per document are allowed but the UI should encourage folder-level ACLs.

### 2.2 Repository

```sql
folder (id uuid pk, parent_id uuid null fk folder, name text not null,
        path ltree not null,            -- ids of ancestors incl. self (uuid hex w/o dashes); rename-safe
        acl_id uuid not null fk, acl_inherited bool not null default true,
        default_template_id uuid null, default_retention_schedule_id uuid null,
        deleted_at ts null, row_version int not null default 0,
        unique (parent_id, lower(name)) where deleted_at is null)
-- idx: gist(path); (parent_id); (acl_id)

document (id uuid pk, folder_id uuid not null fk, template_id uuid null fk, name text not null,
          status doc_status not null,   -- enum, see section 3
          current_version_id uuid null fk document_version,   -- null only while status='captured' and v1 not committed
          acl_id uuid not null fk, acl_inherited bool not null default true,
          retention_schedule_id uuid null fk, retention_start_at ts null, disposition_due_at ts null,
          legal_hold bool not null default false,               -- cache of exists(active legal_hold_item)
          is_record bool not null default false, declared_at ts null,
          created_by uuid fk user, ingest_job_id uuid null,
          deleted_at ts null, row_version int not null default 0)
-- idx: (folder_id, lower(name)); (acl_id); (status); (template_id); (disposition_due_at) where legal_hold=false and status='retained'
-- Documents are single-filed (one folder). Multi-filing = document_link type 'reference' (decision ADR-12).

document_version (id uuid pk, document_id uuid not null fk, version_no int not null,
                  label text null,                       -- optional "1.0"/"1.1" display; version_no is authoritative
                  original_blob_sha256 bytea not null fk file_blob,   -- the immutable original for this version
                  original_filename text, mime text, page_count int null,
                  created_by uuid fk, comment text, source text check (source in ('ingest','checkin','restore')),
                  unique (document_id, version_no))
-- IMMUTABLE: trigger rejects UPDATE/DELETE (except physical purge by disposition, run as dms_records role)

document_lock (document_id uuid pk fk, locked_by uuid fk user, locked_at ts, expires_at ts, reason text)
-- checkout = insert (fails on conflict -> 409 LOCKED); checkin = new version + delete lock in one tx.
-- expired locks are ignored by checks and cleaned by a job; admin can force-unlock (audited).

document_link (from_id uuid fk document, to_id uuid fk document, type text check (type in
               ('attachment_of','reference','supersedes','related','email_parent')),
               created_by uuid, pk (from_id, to_id, type))
```

Concurrency: every mutable aggregate carries `row_version`; API exposes it as `ETag`; mutations require `If-Match` (412 on mismatch). Checkin additionally requires the caller to hold the lock.

### 2.3 Content (content-addressed, immutable)

```sql
volume    (id uuid pk, name text unique, kind text check (kind in ('s3')), bucket text, prefix text,
           endpoint text, kms_key_ref text null, is_default bool, write_enabled bool, worm bool default false)
file_blob (sha256 bytea pk,                 -- content address, 32 bytes
           size bigint not null, mime text not null, volume_id uuid not null fk,
           storage_key text not null,       -- '<prefix>/sha256/ab/cd/<hex>'
           encryption text not null,        -- 'sse-kms:<key ref>' / 'sse-s3'
           first_seen_at ts, purge_state text null check (purge_state in ('pending','purged')))
page      (id uuid pk, version_id uuid fk document_version, page_no int,
           image_blob_sha256 bytea null fk file_blob, text_blob_sha256 bytea null fk file_blob,
           width_px int, height_px int, dpi int, ocr_confidence real null, is_blank bool default false,
           unique (version_id, page_no))
rendition (id uuid pk, version_id uuid fk, kind text check (kind in
           ('pdf','thumbnail','page_image','ocr_text','ocr_hocr','redacted_pdf','preview')),
           page_no int null, blob_sha256 bytea fk file_blob, params_hash text not null,   -- hash of producer+params
           produced_by text not null,       -- stage name + version
           unique (version_id, kind, coalesce(page_no,0), params_hash))
upload    (id uuid pk, created_by uuid, staging_key text, size bigint, sha256_claimed bytea null,
           status text check (status in ('pending','complete','consumed','expired')), expires_at ts)
```

Rules:
- Upload → staging key (presigned PUT/multipart) → worker streams it, computes SHA-256, verifies size/claimed hash, sniffs MIME, virus-scans → copies to `sha256/...` key if absent → inserts `file_blob` (`on conflict do nothing`) → deletes staging object. Dedup is **per deployment** (see ADR-04 multi-tenancy).
- Originals (`document_version.original_blob_sha256`) and renditions are never overwritten: a different byte stream has a different key. Redaction, rotation, cleanup output = **new rendition**, never a new original. Image cleanup output is a rendition; OCR runs on the cleaned rendition; viewer shows cleaned pages by default, original on demand.
- No reference counts. **Blob GC** = mark-and-sweep job: blob eligible for purge when no `document_version`, `page`, `rendition`, `upload` references it and it is older than a grace period (7 days). Disposition marks versions purged first, then GC removes blobs. Because blobs are shared via dedup, disposition **never deletes a blob directly**.
- Optional WORM: volumes with `worm=true` use S3 Object Lock (governance mode) with retention set from the record's disposition date; requires bucket created with lock enabled (ADR-14).

### 2.4 Metadata

```sql
template       (id uuid pk, key text unique, name text, doc_type text, version int not null default 1,
                status text check (status in ('draft','active','retired')), classification_rules jsonb null)
template_field (id uuid pk, template_id uuid fk, key text, label text,
                type text check (type in ('text','number','money','date','datetime','boolean','enum','lookup','user')),
                required bool, multi bool default false, validation jsonb,   -- {regex,min,max,enum[],lookup:{connector,query}}
                searchable bool default true, sort_order int, retired bool default false,
                unique (template_id, key))
field_value    (document_id uuid fk, field_id uuid fk, ordinal smallint default 0,
                value_text text null, value_num numeric null, value_date date null, value_ts ts null, value_bool bool null,
                confidence real null, source text check (source in ('user','extraction','import','lookup')),
                pk (document_id, field_id, ordinal))
-- idx per type: (field_id, value_text), (field_id, value_num), (field_id, value_date) — supports range + equality field search
tag            (id uuid pk, name citext unique, color text)
document_tag   (document_id, tag_id, pk(document_id, tag_id))
```

Typed EAV (not jsonb) is chosen for range queries and per-field indexes; `search_document.fields jsonb` carries a denormalized copy for display and OpenSearch mapping. Metadata changes do not create content versions; history is reconstructed from `audit_event.details` (before/after diff). Template changes are additive (add field / retire field); breaking type changes require a new template key.

### 2.5 Search projection (Postgres FTS implementation of `SearchProvider`)

```sql
search_document (document_id uuid pk, acl_id uuid, folder_path ltree, template_id uuid, status doc_status,
                 name text, fields jsonb, tags text[], tsv_meta tsvector, updated_at ts, source_event_id bigint)
search_page     (document_id uuid, version_id uuid, page_no int, tsv tsvector, pk(document_id, page_no))
saved_search    (id uuid pk, owner_id uuid, name text, query jsonb, shared_with_acl_id uuid null)
-- idx: gin(tsv_meta), gin(search_page.tsv), gin(name gin_trgm_ops) for fuzzy, gist(folder_path), (acl_id), gin(fields jsonb_path_ops)
```

Per-page tsvectors avoid the 1 MB tsvector limit on long OCR'd documents and give hit-page navigation. Projection tables are written **only** by the search indexer consumer; the API never reads them for authorization (it still re-checks ACL on open).

### 2.6 Capture & processing

```sql
ingest_job  (id uuid pk, source text check (source in ('upload','scan','email','form','bulk','api','mobile')),
             status text check (status in ('queued','running','review','completed','failed','cancelled')),
             stage text null, target_folder_id uuid, template_hint_id uuid null, metadata_hint jsonb,
             submitted_by uuid, idempotency_key text null, attempts int default 0,
             errors jsonb not null default '[]', document_id uuid null, batch_id uuid null, updated_at ts)
ingest_item (id uuid pk, job_id uuid fk, upload_id uuid, blob_sha256 bytea null, role text check (role in
             ('primary','attachment','email_body','form_data')), order_no int)
ingest_stage_run (job_id uuid, stage text, attempt int, status text, started_at ts, finished_at ts,
                  stage_version text, output jsonb, error jsonb, pk(job_id, stage, attempt))
review_item (id uuid pk, job_id uuid, document_id uuid, reason text check (reason in
             ('low_confidence','validation_failed','unclassified','manual')), payload jsonb,
             assigned_to uuid null, status text check (status in ('open','claimed','resolved')), resolved_by uuid null)
idempotency_key (key text, principal_id uuid, endpoint text, request_hash bytea, response_status int,
                 response_body jsonb, expires_at ts, pk(principal_id, endpoint, key))
```

Stage order: `scan (AV + type check)` → `normalize (split/convert to PDF+page images)` → `cleanup` → `ocr` → `classify` → `extract` → `validate` → `file`. `scan` and `normalize` are additions to the README list: they are required before any other stage can safely touch the bytes. Each stage is idempotent: output keyed by `(version_id, stage, stage_version, params_hash)`; a re-run finds existing renditions and skips work.

### 2.7 Annotation, workflow, records, audit

```sql
annotation (id uuid pk, page_id uuid fk, version_id uuid, type text check (type in
            ('highlight','note','stamp','redaction','ink','arrow')), geometry jsonb, payload jsonb,
            author_id uuid, visibility text check (visibility in ('private','shared')), deleted_at ts null, row_version int)
-- 'redaction' annotations are proposals until "apply redactions" burns them into a redacted_pdf rendition
-- (rasterize pages + drop text layer for redacted regions); after apply, they are locked.

workflow_def      (id uuid pk, key text, version int, name text, definition jsonb, status text, unique(key, version))
workflow_instance (id uuid pk, def_id uuid, document_id uuid, state text, context jsonb, started_by uuid,
                   started_at ts, ended_at ts null, outcome text null)
task              (id uuid pk, instance_id uuid, step_key text, assignee_user_id uuid null, candidate_group_id uuid null,
                   status text check (status in ('open','claimed','completed','cancelled','escalated')),
                   due_at ts null, escalation_level int default 0, outcome text null, comment text,
                   completed_by uuid null, completed_at ts null)
-- idx: (assignee_user_id, status), (candidate_group_id, status), (due_at) where status in ('open','claimed')

retention_schedule (id uuid pk, code text unique, name text,
                    trigger_event text check (trigger_event in ('created','declared','closed','workflow_completed','field_date')),
                    trigger_field_id uuid null, period interval not null,
                    action text check (action in ('destroy','transfer','review')), requires_approval bool not null default true)
legal_hold      (id uuid pk, name text, reason text, scope jsonb,   -- {type:'documents'|'folder'|'query', ...}
                 created_by uuid, released_at ts null, released_by uuid null)
legal_hold_item (hold_id uuid, document_id uuid, added_at ts, pk(hold_id, document_id))  -- materialized scope
disposition_batch (id uuid pk, created_at ts, status text check (status in ('proposed','approved','rejected','executing','done')),
                   approved_by uuid null, approved_at ts null)
disposition_item  (batch_id uuid, document_id uuid, action text, result text null, executed_at ts null, pk(batch_id, document_id))

audit_event (id bigint generated always as identity, occurred_at ts not null default now(),
             actor_id uuid null, actor_type text check (actor_type in ('user','service','system')), on_behalf_of uuid null,
             action text not null,          -- 'document.read_content', 'document.update_meta', 'acl.change', 'auth.denied', ...
             resource_type text, resource_id uuid, document_id uuid null,
             outcome text check (outcome in ('success','denied','error')),
             request_id text, ip inet, user_agent text, details jsonb,
             prev_hash bytea, hash bytea not null,
             primary key (occurred_at, id)) partition by range (occurred_at);   -- monthly partitions
-- idx: (resource_type, resource_id, occurred_at desc), (actor_id, occurred_at desc), (document_id, occurred_at desc)
```

**Append-only audit**: application DB role has `INSERT, SELECT` only on `audit_event`; `BEFORE UPDATE OR DELETE` trigger raises; old partitions detached to archive (cold storage export) only by a separate `dms_audit_admin` role. Tamper evidence: `hash = sha256(prev_hash || canonical(row))`, chained per partition via a single-writer sequence (serialize with an advisory lock; acceptable at expected volume — revisit if > ~2k events/s). Nightly job verifies chain and writes the head hash to the audit log itself and to object storage.

**Legal hold `document.legal_hold` cache** is maintained in the same transaction that inserts/deletes `legal_hold_item` rows; a nightly job reconciles it.

---

## 3. Document lifecycle state machine

`doc_status` enum: `captured, processing, review, filed, in_workflow, active, retained, disposition_pending, disposed, failed, trashed`.

Mapping to README: Captured = `captured`; Indexed = `processing`/`review`; Stored = `filed`; In workflow = `in_workflow`; Active = `active`; Retention period = `retained`; Disposed = `disposed`. `failed` and `trashed` are additions.

| From | To | Trigger (actor) | Guards | Event emitted |
|---|---|---|---|---|
| — | captured | ingest accepted, v1 original stored (Capture) | blob passed `scan` stage; target folder CREATE right | `document.captured` |
| captured | processing | pipeline picks job (Processing) | — | `document.processing_started` |
| processing | review | a stage flags low confidence / validation failure | — | `document.review_required` |
| processing | failed | stage exhausted retries | — | `document.processing_failed` |
| failed | processing | retry (operator) | job not cancelled | `document.processing_started` |
| review | processing | reviewer requests re-run (e.g. re-OCR) | — | `document.processing_started` |
| processing / review | filed | all stages ok / reviewer resolves | required template fields present & valid | `document.filed` |
| filed | in_workflow | auto-start rule or user START_WORKFLOW | workflow def active | `workflow.started` |
| filed | active | no workflow configured / user release | — | `document.activated` |
| active | in_workflow | user START_WORKFLOW | no other blocking instance | `workflow.started` |
| in_workflow | active | instance completed (approved) | — | `workflow.completed`, `document.activated` |
| in_workflow | filed | instance rejected/cancelled | — | `workflow.completed(outcome=rejected)` |
| active | retained | declare record (MANAGE_RECORDS) or rule (workflow end, field date) | schedule assigned; not checked out | `document.record_declared` |
| retained | disposition_pending | retention job: `disposition_due_at <= now()` | **no legal hold** | `document.disposition_due` |
| disposition_pending | retained | disposition rejected / period extended | — | `document.disposition_rejected` |
| disposition_pending | disposed | disposition executed | **no legal hold (re-checked at execution, row locked)**; batch approved if `requires_approval` | `document.disposed` |
| captured/review/filed/active/failed | trashed | DELETE right | not a record, **no legal hold**, not locked by other, no open workflow | `document.trashed` |
| trashed | previous status | restore (DELETE right) | within trash retention | `document.restored` |
| trashed | (purged) | trash-purge job after N days | **no legal hold** | `document.purged` |

Orthogonal (not status) state: lock (`document_lock`), legal hold (`legal_hold` flag), record (`is_record`). Status changes only via `DocumentLifecycleService.transition(doc, to, ctx)`, which validates against the table above (defined in `packages/domain/lifecycle.ts`), writes audit, and inserts the outbox event in the same transaction.

Edit rules by status: new versions allowed in `filed, active, in_workflow` (if the workflow step permits); metadata edits allowed in `review, filed, active, in_workflow`; `retained` and later are content-immutable. `disposed` keeps a metadata stub (id, name, template, schedule, disposition evidence) — what is kept is an open question (Q9). Applying a legal hold to a `disposition_pending` document moves it back to `retained`.

---

## 4. API contract conventions

| Topic | Convention |
|---|---|
| Style | REST/JSON, resource nouns, `camelCase` fields, UUIDv7 string ids, ISO-8601 UTC timestamps. |
| Versioning | URI prefix `/api/v1`. Additive changes only within v1; breaking = `/api/v2`. OpenAPI spec in `packages/contracts` is source of truth; CI diffs spec for breaking changes. |
| Auth | `Authorization: Bearer <OIDC access token>` for API/SDK; web uses BFF session cookie (ADR-09). Scopes: `dms.read`, `dms.write`, `dms.admin`, `dms.portal`. |
| Pagination | Cursor-based: `?limit=50&cursor=<opaque>` → `{ items: [...], nextCursor: string|null }`. Max limit 200. No total counts by default (`?includeTotal=true` allowed on search, approximate). |
| Filtering/sorting | `?sort=-createdAt,name`; filters as named query params; complex search via `POST /search` with JSON body. |
| Errors | RFC 9457 `application/problem+json`: `{type, title, status, detail, code, instance, errors?[] }`. Stable `code` values, e.g. `DOCUMENT_LOCKED`, `LEGAL_HOLD_ACTIVE`, `INVALID_TRANSITION`, `VERSION_CONFLICT`, `ACL_DENIED`. 404 is returned instead of 403 when the caller lacks READ_META (no existence leak). |
| Concurrency | `ETag` = `row_version`; `If-Match` required on PUT/PATCH/DELETE and checkin; 412 on mismatch, 428 if missing. |
| Idempotency | `Idempotency-Key` header **required** on `POST /ingest`, `POST /uploads`, `POST /documents/{id}/checkin`; optional on other POSTs. Stored 24 h per (principal, endpoint, key) with request hash; replay returns stored response; same key + different body → 422 `IDEMPOTENCY_KEY_REUSED`. |
| Async | Long operations return `202 Accepted` + `Location` of a job/status resource. |
| Content | Binary reads: API checks ACL, writes audit, then `302` to a presigned URL (TTL 60 s, `response-content-disposition` set). Page images/thumbnails are streamed via API with `Cache-Control: private`. Redacted rendition is served unless caller has VIEW_UNREDACTED and asks `?original=true`. |
| Uploads | `POST /uploads` → presigned single or multipart URLs → `POST /uploads/{id}/complete`. Small files (< 20 MB) may be sent as `multipart/form-data` directly to `POST /ingest`. |
| Rate limits | Per principal token bucket; `429` + `Retry-After`. |
| Tracing | `traceparent` accepted/propagated; `X-Request-Id` echoed and stored in audit. |

### 4.1 Endpoints by module and phase

| Module | Endpoint | Phase |
|---|---|---|
| IAM | `GET /me`, `GET /me/permissions` | P1 |
| IAM/Admin | `GET/POST /users`, `PATCH /users/{id}`, `GET/POST /groups`, `PUT /groups/{id}/members`, `GET/POST /roles`, `PUT /users/{id}/roles` | P1 |
| IAM | `GET /acls/{id}`, `PUT /acls/{id}/entries`, `POST /acls` (named), `GET /{folders|documents}/{id}/acl`, `PUT /{folders|documents}/{id}/acl` (`{inherit:bool, aclId?, entries?}`), `GET /{folders|documents}/{id}/effective-rights` | P1 |
| Content | `POST /uploads`, `POST /uploads/{id}/complete` | P1 |
| Capture | `POST /ingest` (Idempotency-Key), `GET /ingest/{id}`, `GET /ingest?status=&source=`, `POST /ingest/{id}/retry`, `POST /ingest/{id}/cancel` | P1 (upload source, minimal stages), P3 (full) |
| Capture | `POST /ingest/bulk` (CSV manifest + upload refs), `GET /ingest/batches/{id}` | P3 |
| Capture | `GET/POST /capture/sources` (watched folders, mailboxes, forms) | P3 |
| Processing | `GET /review-items?status=`, `POST /review-items/{id}/claim`, `POST /review-items/{id}/resolve` | P3 |
| Repository | `GET /folders/root`, `GET /folders/{id}`, `GET /folders/{id}/children`, `POST /folders`, `PATCH /folders/{id}` (rename/move), `DELETE /folders/{id}` | P1 |
| Repository | `GET /documents?folderId=`, `GET /documents/{id}`, `PATCH /documents/{id}` (name, folder move), `DELETE /documents/{id}` (trash), `POST /documents/{id}/restore` | P1 |
| Repository | `POST /documents/{id}/checkout`, `POST /documents/{id}/checkin` (uploadId, comment), `DELETE /documents/{id}/checkout` (cancel / force) | P1 |
| Repository | `GET /documents/{id}/versions`, `GET /documents/{id}/versions/{n}`, `POST /documents/{id}/versions/{n}/restore` | P1 |
| Content | `GET /documents/{id}/content?version=&original=`, `GET /documents/{id}/pages/{n}?version=&size=`, `GET /documents/{id}/pages/{n}/text`, `GET /documents/{id}/thumbnail`, `GET /documents/{id}/renditions` | P1 (content, pages, thumbnail), P3 (text) |
| Repository | `GET/POST /documents/{id}/links`, `DELETE /documents/{id}/links/{toId}/{type}` | P2 |
| Metadata | `GET /documents/{id}/metadata`, `PUT /documents/{id}/metadata` (If-Match), `PUT /documents/{id}/template` | P2 |
| Metadata | `GET/POST /tags`, `PUT /documents/{id}/tags` | P2 |
| Metadata/Admin | `GET/POST /templates`, `GET/PATCH /templates/{id}`, `POST /templates/{id}/fields`, `PATCH /templates/{id}/fields/{fieldId}` | P2 |
| Search | `GET /search?q=&folder=&template=&fields[x]=&cursor=`, `POST /search` (structured query), `GET /search/suggest?q=` | P2 |
| Search | `GET/POST /saved-searches`, `GET/PUT/DELETE /saved-searches/{id}` | P2 |
| Annotation | `GET /documents/{id}/annotations?version=`, `POST /documents/{id}/annotations`, `PATCH/DELETE /annotations/{id}` | P2 |
| Annotation | `POST /documents/{id}/redactions/apply` (202 → job) | P3 |
| Workflow | `GET/POST /workflow-defs`, `POST /workflow-defs/{key}/versions`, `POST /workflows/{key}/start` (`{documentId}`), `GET /workflow-instances/{id}`, `POST /workflow-instances/{id}/cancel` | P4 |
| Workflow | `GET /tasks?assignee=me&status=`, `GET /tasks/{id}`, `POST /tasks/{id}/claim`, `POST /tasks/{id}/complete` (`{outcome, comment}`), `POST /tasks/{id}/delegate` | P4 |
| Notifications | `GET /notifications`, `POST /notifications/{id}/read`, `GET/PUT /me/notification-settings` | P4 |
| Records | `GET/POST /retention-schedules`, `PATCH /retention-schedules/{id}`, `POST /documents/{id}/declare-record`, `PUT /documents/{id}/retention` | P5 |
| Records | `GET/POST /legal-holds`, `GET /legal-holds/{id}/documents`, `POST /legal-holds/{id}/release` | P5 |
| Records | `GET /retention/due`, `POST /disposition-batches`, `POST /disposition-batches/{id}/approve`, `/reject`, `GET /disposition-batches/{id}` | P5 |
| Audit | `GET /audit?resourceType=&resourceId=&actorId=&from=&to=` (requires `audit.read`), `GET /audit/export` (202), `GET /audit/verify` | P1 (query), P5 (export/verify) |
| Admin | `GET/POST /volumes`, `PATCH /volumes/{id}`, `GET /admin/jobs` (queue health), `GET /admin/system` | P1 (volumes read-only), P3 |
| Integrations | `GET/POST /webhooks`, `GET/POST /connectors`, `POST /esign/envelopes`, `POST /esign/callback`, `POST /integrations/{connector}/lookup` | P6 |
| Portal | `GET /portal/v1/documents`, `GET /portal/v1/documents/{id}`, `GET /portal/v1/search` (read-only scope, published-only) | P6 |

**Cross-plan note:** all document creation goes through `POST /ingest` from P1 (with only `scan` + `normalize` + `thumbnail` stages). There is no separate `POST /documents` with file body; this avoids two creation paths (README lists `POST /documents`; keep it only for creating metadata-only/placeholder documents, P2).

---

## 5. Events and outbox

**Mechanism.** Every state-changing transaction inserts rows into `outbox_event` in the same transaction:

```sql
outbox_event (id bigint identity pk, event_id uuid unique, type text, aggregate_type text, aggregate_id uuid,
              document_id uuid null, payload jsonb, actor_id uuid null, trace_context jsonb,
              occurred_at ts default now(), published_at ts null)
consumer_offset   (consumer text pk, last_event_id bigint)        -- for ordered pollers
processed_event   (consumer text, event_id uuid, pk(consumer, event_id))  -- dedupe for at-least-once handlers
```

Relay (in `apps/worker`) polls `published_at is null order by id` with `FOR UPDATE SKIP LOCKED`, fans out to per-consumer queues (pg-boss jobs), sets `published_at`. Delivery is at-least-once; consumers are idempotent via `processed_event`. Ordering per `aggregate_id` is preserved by using a singleton key per document on the indexer queue. Events payloads are thin (ids + changed fields + `row_version`); consumers re-read state. Outbox rows retained 7 days then deleted (audit is the durable history, not the outbox).

| Event | Producer | Consumers |
|---|---|---|
| `document.captured` | Capture | Pipeline (start job), Search (hidden projection), Notifications (uploader) |
| `ingest.stage_completed` / `ingest.stage_failed` | Pipeline | Pipeline (next stage), Admin metrics, Notifications (on final failure) |
| `document.review_required` | Pipeline | Review queue (create `review_item`), Notifications (review group) |
| `document.filed` | Lifecycle | Search, Workflow (auto-start rules), Records (compute retention start if trigger=created) |
| `document.version_created` | Repository | Pipeline (OCR/renditions for new version), Search, Workflow (step hooks) |
| `document.metadata_updated` | Metadata | Search, Records (if trigger=field_date), Workflow (rules) |
| `document.moved` / `acl.reassigned` | Repository/IAM | Search (re-project `acl_id`, `folder_path`) |
| `acl.changed` (entries) / `membership.changed` | IAM | API caches (readable ACL ids invalidation) — no reindex |
| `document.locked` / `document.unlocked` | Repository | Search (lock badge), Notifications |
| `annotation.created/updated/deleted` | Annotation | Search (note text, optional), Notifications (mentions) |
| `redaction.applied` / `rendition.created` | Annotation/Pipeline | Search (re-index text from redacted rendition for users lacking VIEW_UNREDACTED — see risk R6) |
| `workflow.started` / `task.created` / `task.completed` / `task.escalated` / `workflow.completed` | Workflow | Lifecycle (status), Notifications, Records (trigger=workflow_completed), Integrations (webhooks) |
| `document.record_declared` / `document.disposition_due` / `document.disposed` | Records | Search (status / remove), Notifications (records managers), Integrations |
| `legal_hold.applied` / `legal_hold.released` | Records | Search (hold flag), Records (recompute disposition eligibility) |
| `document.trashed` / `document.restored` / `document.purged` | Lifecycle | Search, Content GC (purge) |

**Audit is not an outbox consumer.** Audit rows are written synchronously in the request transaction (writes) or immediately after the authorization decision (reads/denials), so they cannot be lost or lag. An optional `audit.exporter` (P5) streams `audit_event` to a SIEM. Webhooks (P6) subscribe to a whitelisted subset of outbox events.

---

## 6. Cross-cutting NFRs

### 6.1 Security
- **Single enforcement point:** `DocumentAccessService.load(docId, requiredRight)` is the only way controllers obtain a document; it resolves rights (section 2.1), applies overlays, writes the audit event (success or `denied`) and throws 404/403. Lint rule (eslint `no-restricted-imports`) forbids importing repository DAOs from controllers. Lists/search use the `readable_acl_ids` predicate in SQL.
- **Audit coverage:** every document read (metadata, content, page, text, download, search-result open) and every write is audited. Listing/search results are audited as one `search.executed` event with result ids (not one per row). Audit write failure fails the request (fail closed).
- **Defense in depth:** Postgres roles per app (`dms_api`, `dms_worker`, `dms_records`, `dms_audit_admin`), least privilege; triggers enforce immutability of `document_version`, `file_blob`, `audit_event`.
- **Input safety:** AV scan (ClamAV) and MIME sniffing before any processing; pipeline workers run sandboxed (no network except S3/DB, resource limits) since they parse untrusted PDFs/TIFFs/Office files.
- **Sessions:** web via BFF cookie (`HttpOnly`, `SameSite=Lax`, CSRF token); access tokens never in `localStorage`.
- **Redaction:** burned-in rendition rasterizes redacted regions and removes text underneath; OCR text for redacted pages is regenerated from the redacted rendition; originals remain readable only with VIEW_UNREDACTED.

### 6.2 Encryption
- TLS 1.2+ everywhere, including API↔Postgres and API↔S3 (MinIO with TLS in non-dev envs).
- At rest: object storage SSE-KMS (MinIO + KES locally/on-prem; cloud KMS in cloud), Postgres storage encryption (managed service or LUKS on-prem), encrypted backups.
- Per-volume KMS key ref on `volume`; enables key rotation and, if ever needed, crypto-shredding per volume.
- Secrets via env/secret manager; nothing in repo.

### 6.3 Observability
- OpenTelemetry traces API → outbox (trace context stored on event) → queue job → worker stage; one trace per ingest job end-to-end.
- Structured JSON logs (pino) with `requestId`, `traceId`, `principalId`, `documentId`; no document content or metadata values in logs.
- Metrics (Prometheus): request latency/error by route, queue depth & age per queue, stage duration/failure rate, OCR pages/min, outbox lag (oldest unpublished age), audit insert latency, search latency, ACL cache hit rate.
- `ingest_job` + `ingest_stage_run` are the user-visible job status; admin console shows failed jobs with retry.
- Health: `/health/live`, `/health/ready` (DB, S3, queue).
- Proposed SLOs (to confirm, Q2): p95 metadata reads < 200 ms, p95 search < 1 s at 10M docs, page image first byte < 500 ms, ingest to searchable < 5 min for a 20-page scan at nominal load.

### 6.4 Multi-tenancy — recommendation
**Single-tenant per deployment (one organization per installation; isolation by separate DB, bucket and KMS key).** Rationale: DMS buyers with records/legal-hold obligations usually require hard data isolation; ACLs, dedup, audit hash chains and retention jobs stay simple; no RLS on every query. Cost: no shared SaaS economics. **If a multi-tenant SaaS is a goal, decide now** — the alternative is `tenant_id` on every table + Postgres RLS + tenant-scoped dedup and audit chains, which is expensive to retrofit (Q1). The schema above keeps an organization-level `settings` table so a future "deployment per tenant" control plane is possible without schema changes.

---

## 7. Architecture Decision Records

Status: **A** = accepted (shared decision or low-risk), **P** = proposed (conception recommends, chief to confirm), **O** = open (user must decide).

| ADR | Decision | Status | Notes / alternatives |
|---|---|---|---|
| 01 | TS monorepo, pnpm workspaces, Turborepo for task caching | A/P | Turborepo is a proposal; Nx is the alternative. |
| 02 | NestJS modular monolith (`api`) + separate `worker` process from same code | P | Microservices rejected for now; module boundaries per section 1 allow later extraction. |
| 03 | PostgreSQL 16+ with `ltree`, `pg_trgm`, `citext`; plain-SQL forward-only migrations | A/P | Query layer: **Kysely** (typed SQL, no hidden queries) proposed over Prisma (weak on ltree/partitioning/RLS) and TypeORM. Q11. |
| 04 | Single-tenant per deployment | O (recommended) | See 6.4. Q1. |
| 05 | Content-addressed blobs (SHA-256), immutable originals & renditions, mark-and-sweep GC | P | Dedup scope = deployment. Disposition never deletes blobs directly. |
| 06 | ACL model: shared ACL objects, effective `acl_id` denormalized on resources, allow/deny bitmask, deny wins | P | Enables cheap search filtering in PG and OpenSearch. Alternative (per-user materialized rights) rejected: write amplification. |
| 07 | Queue: **pg-boss** (Postgres-backed) behind `packages/queue` port | P | No Redis to operate; transactional enqueue. Switch to BullMQ/Redis or RabbitMQ/SQS if > ~500 jobs/s. Q6. |
| 08 | Transactional outbox + relay; at-least-once, idempotent consumers | P | Debezium/CDC rejected for v1 (ops weight). |
| 09 | Auth: OIDC Authorization Code + PKCE; web via BFF session cookie in `api`; bearer for SDK/integrations; groups from IdP claims or SCIM | P | IdP choice open (Keycloak for dev). Q4. |
| 10 | Search: `SearchProvider` port; PG FTS with per-page tsvector, `pg_trgm` fuzzy; OpenSearch adapter when > ~5–10M docs or relevance needs grow | A/P | Projection tables written only by indexer, so switching is a consumer swap + backfill. FTS language config Q5. |
| 11 | Lifecycle state machine in `packages/domain`, single `DocumentLifecycleService` | P | Section 3. |
| 12 | Single-filing of documents; multi-filing via `reference` links | P | Alternative (many-to-many folder membership) complicates ACL inheritance. |
| 13 | Audit synchronous, append-only, partitioned, hash-chained | P | Read auditing volume risk (R3). |
| 14 | Immutability: DB triggers + no-overwrite keys; optional S3 Object Lock for record volumes | O | Requires lock-enabled buckets created up front. Q8. |
| 15 | Workflow engine: in-house, JSON-defined state machine (steps, assignee rules, outcomes, SLA timers) on Postgres | O (recommended) | Alternatives: Temporal (strong, heavy ops), Camunda/BPMN (BPMN modelling for business users, JVM). Q7. |
| 16 | OCR: Tesseract 5 (self-hosted) behind `OcrEngine` port; cloud OCR adapter optional | O | Quality on poor scans/handwriting vs data residency. Q3. |
| 17 | API: REST `/api/v1`, OpenAPI-first in `packages/contracts`, problem+json, cursor pagination, Idempotency-Key | P | Section 4. |
| 18 | Binary delivery via ACL check + audit + short-lived presigned redirect | P | Presigned URL could be shared within 60 s; acceptable. Alternative: stream everything via API (simpler audit semantics, more API load). |
| 19 | Web client: React + Vite SPA, TanStack Query, generated SDK; PDF.js viewer | P | UI planner owns detail. |
| 20 | Observability: OpenTelemetry + pino + Prometheus | P | Backend (Grafana stack vs vendor) depends on deployment target (Q10). |
| 21 | Object storage local dev: MinIO; code only against S3 API, test against a second S3 implementation | A (with concern) | MinIO community edition distribution/licensing (AGPLv3, reduced community builds since 2025) — fine for dev, check for on-prem distribution; alternatives SeaweedFS, Garage, Ceph RGW. |

### Concerns on shared decisions (flagged, not changed)
1. **Queue technology is not decided** by the shared decisions; it drives ops footprint (Redis or not). ADR-07 proposes pg-boss.
2. **Postgres FTS**: the default `tsvector` limits (1 MB, 16k positions) break on large OCR'd docs unless per-page indexing is used (done above); multilingual stemming needs a per-document language column. Fuzzy needs `pg_trgm`.
3. **OIDC only** gives authentication; AD group membership for ACLs needs group claims (size limits in Entra ID tokens) or SCIM/LDAP sync. Must be planned in P1.
4. **MinIO** licensing/distribution changes (see ADR-21).

---

## 8. Risks and unknowns

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | ACL evaluation and search filtering degrade with many private ACLs or users in thousands of groups | Slow lists/search | Shared ACL objects, folder-level defaults, `readable_acl_ids` cache; load test at 10M docs / 50k ACLs in P2. |
| R2 | OCR quality/throughput (poor scans, handwriting, non-Latin scripts) | Missing search hits, review queue overload | Confidence thresholds, cleanup stage, OCR engine port to swap engines; horizontal OCR workers. |
| R3 | Read-audit volume (every page view) bloats DB | Storage cost, insert latency | Monthly partitions, page reads aggregated per document-open session, archive old partitions to object storage. |
| R4 | Dedup vs disposition/erasure: same blob referenced by a disposed and a live document | Blob cannot be destroyed; "destroy" semantics questioned by auditors | GC only after zero references; document this in records policy; optional per-volume crypto-shredding. |
| R5 | GDPR erasure vs retention / legal hold conflicts | Compliance exposure | Legal hold and retention take precedence; erasure handled as disposition with approval; needs legal input (Q9). |
| R6 | Redaction leakage via OCR text, search index, thumbnails, or cached renditions | Data breach | Search projection for redacted docs built from redacted text; thumbnails regenerated; viewer serves redacted by default; test suite with known-secret strings. |
| R7 | Malicious files exploit parsers (PDF/TIFF/Office) in workers | RCE | AV scan, sandboxed workers, patched libs, no outbound network. |
| R8 | Workflow engine scope creep (BPMN, parallel gateways, timers, delegation) | P4 overrun | Fixed feature list for v1 engine; revisit Temporal/Camunda at P4 start. |
| R9 | Large files (multi-GB scans, video) and long uploads | Timeouts, memory | Presigned multipart uploads, streaming hash, worker memory limits, max file size config. |
| R10 | Retention date math (time zones, trigger on field dates, schedule edits after declaration) | Wrong disposal dates | Store `retention_start_at` and computed `disposition_due_at`; schedule changes recompute via job with audit; approval before destroy by default. |
| R11 | Bulk migration from legacy systems (unknown source formats, ACL mapping) | P3 slip | CSV manifest + mapping tool; dry-run mode; idempotent bulk ingest keyed by source id. |
| R12 | Integrations (ERP/CRM/e-sign/Office add-ins) are vendor-specific and unknown | P6 estimate unreliable | Connector port + webhook-first; pick vendors before P6 planning. |
| R13 | Single-writer audit hash chain becomes a bottleneck | Write throughput cap | Chain per partition/shard; batch hashing by a background sealer if needed. |
| R14 | Legal hold race with disposition execution | Destroying held records | Disposition executor locks document row `FOR UPDATE` and re-checks `legal_hold` + active hold items before purge; hold insert locks the same row. |

Unknowns needing data: document volumes and growth, peak ingest rate, page counts, number of users/groups, languages, deployment target, compliance regime. Without them, the SLOs in 6.3 and thresholds in ADR-07/10 are placeholders.

---

## Open questions for the user

| Q | Question | Default if unanswered |
|---|---|---|
| Q1 | Multi-tenancy: one organization per deployment, or multi-tenant SaaS? | Single-tenant per deployment |
| Q2 | Expected scale: documents (now / 5 yr), pages/day ingested, concurrent users? | 10M docs, 50k pages/day, 500 concurrent |
| Q3 | OCR: self-hosted Tesseract only, or cloud OCR allowed (data residency)? | Tesseract, port for cloud later |
| Q4 | Identity provider: Entra ID / AD FS / Keycloak / other? Group sync via token claims or SCIM/LDAP? | Keycloak in dev; claims + optional SCIM |
| Q5 | Languages of documents and UI (OCR packs, FTS dictionaries)? | English + French |
| Q6 | Accept pg-boss (no Redis) for the queue? | Yes |
| Q7 | Workflow engine: in-house simple engine vs Temporal vs Camunda/BPMN (do business users model workflows)? | In-house, JSON-defined |
| Q8 | Compliance regime (e.g. ISO 15489, DoD 5015.2, MoReq, GDPR, SEC 17a-4) and need for WORM storage (S3 Object Lock)? | No WORM; DB-enforced immutability |
| Q9 | What survives disposition (metadata stub, certificate of destruction)? How is GDPR erasure handled vs retention? | Stub + audit + destruction certificate |
| Q10 | Deployment target: cloud (which), Kubernetes on-prem, or VM/docker-compose? | Kubernetes, cloud-agnostic |
| Q11 | Query layer: Kysely (proposed) vs Prisma/TypeORM/Drizzle? | Kysely |
| Q12 | Public portal: which documents are public and who publishes them (explicit "publish" action vs ACL `everyone`)? | Explicit publish flag + separate read-only API |
| Q13 | Versioning scheme: simple incrementing numbers, or major/minor (drafts vs published)? | Incrementing + optional label |
| Q14 | Is a desktop client required, or is the web client (plus admin console) enough? | Web only |
| Q15 | E-signature, ERP and CRM vendors to integrate first? | Defer to P6 planning |
