# Phase 15 interfaces: disposition, audit explorer and GC (CORE + PIPE contract for the UI stream)

Status: implemented by the CORE + PIPE stream (T15.01 to T15.03, T15.20, T15.90). Migration `0036_disposition.sql`. Schemas in `packages/contracts/src/disposition.ts`
(plus `audit.ts`, `records-shared.ts`); generated client in `@dms/api-client` (tags `records`, `audit`, `dev`). Builds on `phase14-interfaces.md`.

Screens: S20 Retention due, S21 Disposition batches (typed confirmation), the disposed-document stub with the certificate, A8 Audit explorer.

## 1. Permissions

| Who | What |
|---|---|
| `records.manage` (Records manager) | `GET /retention/due`, `POST /retention/sweep`, `POST /dispositions`, list and read batches |
| `records.dispose_approve` (Records manager) | `POST /dispositions/{id}/approve` and `/reject`; also read batches |
| `audit.read` (Auditor) | `GET /audit`, `GET /audit/verify` |
| `audit.export` (Auditor) | `GET /audit/export`, `GET /audit/exports/{id}[/download]` |
| `READ_META` on the document | `GET /documents/{id}/disposition` and `/disposition-certificate` |
| `admin.pipeline` or `ingest.admin` | `POST /dev/gc` (dev only) |

`admin` holds none of the records permissions. A missing permission is `403 PERMISSION_REQUIRED`. **No four-eyes rule**: the requester may approve their own batch (the plan names none; the Records manager role holds both permissions and the demo uses rita for both).
The UI shows the Records > Retention due / Disposition entries when `/me` `permissions` has `records.manage` or `records.dispose_approve`, and the Audit entry with `audit.read`.

## 2. Retention due (S20) and the sweep

`GET /api/v1/retention/due?state=all|eligible|held&scheduleId&q&limit&cursor` -> `RetentionDuePage`:

```jsonc
{ "items": [{
    "documentId", "name", "folderPath", "status": "active|retained",
    "scheduleId", "scheduleCode", "scheduleName", "trigger": "created|filed|declared|event", "action": "destroy", "approvalRequired": true,
    "startAt": ISO|null,        // the trigger date
    "dueAt": ISO,
    "isRecord": false,
    "held": true, "holds": [{ "id", "name": "Case 2026-17" }],
    "excluded": null | { "code": "LEGAL_HOLD_ACTIVE", "holds": [{ "id", "name" }] },   // why it cannot be proposed now
    "batch": null | { "id", "code", "status" }                                           // the open batch that already carries it
  }],
  "nextCursor": "…"|null,
  "now": ISO,                                                       // the workspace clock (the dev clock moves it)
  "totals": { "due": 6, "eligible": 5, "held": 1, "inBatch": 0 } }   // the whole due set (scheduleId applies; q and state do not)
```

Due = status `active` or `retained`, not trashed, `disposition_due_at <= now` (the **Clock**, so `pnpm demo:clock +8y` works), schedule action `destroy`. Oldest due first. `eligible` = not held and not in an open batch.
Review and transfer schedules are **not** listed or executed yet (known gap). The list is not ACL-filtered: a records manager sees names and folder paths of every due document.
Held documents are **listed** (with `excluded`), so the UI can show "Legal hold: Case 2026-17" (translate the code; same shape as `actions.*.reason`).

`POST /api/v1/retention/sweep` body `{dryRun?: false, createBatch?: false}` -> 200 `RetentionSweepResult`:
`{dryRun, now, cap, scanned, eligible, held, alreadyBatched, capped, excluded: [{documentId, name, reason}] (max 100), batchId|null, batchCode|null}`.
Singleton job `retention.sweep` (cron `DISPOSITION_SWEEP_CRON`, default `0 2 * * *`) runs the same code per tenant with the system actor: it **reports and audits** (`retention.swept`), it never proposes or destroys.
`dryRun` writes nothing (no audit row). `createBatch` proposes the eligible documents as a `pending_approval` batch with `source: "sweep"`. The per-run cap is `DISPOSITION_SWEEP_CAP` (default 500 documents examined; `capped: true` means run again).

## 3. Batches (S21)

| Route | Notes |
|---|---|
| `GET /dispositions?status&limit&cursor` | newest first, `DispositionBatch[]` |
| `POST /dispositions` | body `{documentIds: uuid[1..1000]}` **or** `{all: true, scheduleId?}` (every eligible due document, up to 1000, oldest first) -> 201 `DispositionBatch + skipped[]`, `ETag`. Unknown ids 400 `VALIDATION_FAILED`; nothing eligible 422 `RECORD_RULE_FAILED` (with `skipped`) |
| `GET /dispositions/{id}` | `DispositionBatchDetail`: the batch + first 200 `items` (`itemsNextCursor`) + `log[]` (who, when, what, oldest first), `ETag` |
| `GET /dispositions/{id}/items?status&limit&cursor` | items by document name |
| `POST /dispositions/{id}/approve` | body `{confirm}`; `If-Match` optional -> 200 batch |
| `POST /dispositions/{id}/reject` | body `{reason}` (required); `If-Match` optional -> 200 batch |

`DispositionBatch`: `{id, code: "DB-7K3F9Q", status, source: manual|sweep, autoApproved, itemCount, counts: {pending, done, skipped, failed}, requestedBy, requestedAt, approvedBy, approvedAt, rejectedBy, rejectedAt, rejectReason, startedAt, finishedAt, rowVersion}` (users are `{id, displayName, email}`).
Status: `pending_approval -> approved -> executing -> done | partially_failed`, or `pending_approval -> rejected`. Poll `GET /dispositions/{id}` while `approved`/`executing` (about every 2 s); `counts` moves as items finish.

**Approval rule.** A batch whose schedules **all** have `approvalRequired: false` is created `approved` (`autoApproved: true`, log entry `auto_approved`) and executes at once. Any schedule that requires approval makes the whole batch `pending_approval`.
**Typed confirmation**: `confirm` must equal the batch **id or its code** (case-insensitive, trimmed); anything else is `422 CONFIRMATION_MISMATCH` (nothing changes). The UI asks the person to type the code (`DB-…`) shown in the dialog.
A status other than `pending_approval` is `409 INVALID_TRANSITION` for approve and reject; a stale `If-Match` is 412.

A document is in at most one open batch (`IN_BATCH`). Rejecting a batch touches no document: they return to the due list. Documents change status only when executed.

`skipped[]` (create) and `items[].reason` use `DispositionReason`: `{code: LEGAL_HOLD_ACTIVE, holds}`, `NOT_DUE`, `IN_BATCH {batch}`, `NOT_ELIGIBLE {status}`, `DOCUMENT_GONE`, `ACTION_NOT_SUPPORTED`, `ERROR {message}` (translate the code).
Item `status`: `pending|done|skipped|failed`. Log `kind`: `created, auto_approved, approved, rejected, executing, item_done, item_skipped, item_failed, done, partially_failed`.

## 4. The executor and the disposed document

Job `disposition.execute` (per batch, `singletonKey`, resumes after a crash: it only touches `pending` items). **Each item runs in its own transaction**:

1. `SELECT ... FOR UPDATE` the document, then **re-check live**: deleted -> skipped `DOCUMENT_GONE`; status not active/retained -> `NOT_ELIGIBLE`; `activeHoldsOf(...)` not empty -> skipped `LEGAL_HOLD_ACTIVE` (the document is untouched); not due any more (clock earlier, schedule changed) -> `NOT_DUE`.
   Records (`isRecord`) are disposable here: the executor does not call `assertDocumentGuard('delete')` (it refuses records); it calls `activeHoldsOf` instead.
2. `active|retained -> disposition_pending -> disposed` (audited `document.disposition_due` and `document.disposed`, actor = the approver; the events reach search, which drops the document).
3. `purge_document_content(id)` (SQL, `SECURITY DEFINER`, refuses anything outside an `executing` batch): versions, pages, renditions, rendition claims, annotations, redaction runs, metadata values, tags, links, lock and search rows are deleted; `ingest_job.version_id` is nulled; `current_version_id` becomes null.
   **No blob is deleted here**: dropping the rows is what frees the blobs for the GC (section 6).
4. A **metadata stub** (`document_disposition`: name, folder, template, schedule, disposal date, batch, approver, counts, SHA-256 of every destroyed original) and a **certificate of destruction** (PDF, kept in the row) are written.
5. Audit: `disposition_batch.created|approved|rejected|executing|done|partially_failed` per batch, `document.disposed` per document.

**A disposed document** (`status: "disposed"`, terminal):
- stays in its folder as a stub; **excluded from search** (the indexer removes it); `rights` is `["readMeta"]`; **every `actions.*` is `{allowed: false, reason: {code: "DISPOSED"}}`** (new code, no parameters: "Disposed: content destroyed");
- content reads (`/content`, `/pages/{n}`, thumbnails, renditions, text) answer **410 `DISPOSED`**; mutations and delete answer 410 `DISPOSED` too (the guard runs before the rights check); it cannot be restored from Trash (it is never trashed);
- `GET /documents/{id}/disposition` -> `DocumentDisposition {documentId, name, folderPath, templateName, scheduleCode, scheduleName, action, wasRecord, disposedAt, batch: {id, code}, approvedBy, versionCount, pageCount, sizeBytes, certificateNo, certificateUrl}` (404 when not disposed);
- `GET /documents/{id}/disposition-certificate` -> `application/pdf` (inline; `Content-Disposition: inline; filename="COD-….pdf"`), audited `document.disposition_certificate_downloaded`. Latin-1 characters only in the PDF (others print as `?`); the stub keeps the exact text.

The disposal date and every disposition timestamp come from the workspace Clock (so after `demo:clock +8y` the certificate says 2034).

## 5. Audit explorer (A8)

| Route | Notes |
|---|---|
| `GET /audit?actorId&action&resourceType&resourceId&documentId&outcome&from&to&limit&cursor` | existing; newest first, keyset cursor `(occurred_at, id)`; `action` ending with `.` is a prefix (`disposition_batch.`); each query is audited `audit.queried`. New indexes `(tenant, action, occurred_at desc, id desc)` and `(tenant, actor_id, occurred_at desc, id desc)`; the explorer filters are index-served (checked with EXPLAIN under forced RLS in `phase15.int.test.ts`) |
| `GET /audit/export?<same filters, no limit/cursor>` | **202** `AuditExport {id, status: queued, rowCount: null, truncated, error, createdAt, finishedAt, expiresAt, statusUrl, downloadUrl: null}`; needs `audit.export`; the filters are not echoed |
| `GET /audit/exports/{id}` | poll (about every 2 s) until `status` is `done` (`rowCount`, `downloadUrl`) or `failed` (`error`) |
| `GET /audit/exports/{id}/download` | `text/csv; charset=utf-8` (BOM, CRLF) attachment; 409 while not done; kept 24 h |
| `GET /audit/verify` | `AuditVerify {ok, sealed, unsealed, headSeq, headHash, mismatch: {seq, auditId, reason}|null, checked, firstBadSeq}`: `checked` = `sealed`, `firstBadSeq` = `mismatch.seq` when not ok. Rows not yet sealed (a few seconds) are `unsealed`, not an error |

CSV columns: `id, occurredAt, action, actorType, actorId, actorName, onBehalfOf, resourceType, resourceId, documentId, versionNo, outcome, requestId, ip, userAgent, sealSeq, details` (details as JSON). Cells starting with `= + - @` are prefixed with `'`. At most 200000 rows (`truncated: true` past that). Audit events are never disposed.
Virtualised 1M-row paging: use the cursor with `limit=200`; there is no total count.

## 6. GC (T15.20)

The Phase 10 GC (`maintenance.gc`, daily 03:15) deletes a `file_blob` row, then its object, only when **no foreign key row references it** (catalog-discovered: versions, pages, renditions, redaction runs ...) and it is older than the grace period (`BLOB_GC_GRACE_HOURS`, 24). So a blob shared (deduplicated) with any live document, and every blob of a held document (its versions are never purged), survives by construction; blobs freed by a disposition are deleted at the next run past the grace period.
`maintenance_run.stats` now also carries `skippedShared` (past the grace period but still referenced) and `skippedHeld` (of those, used by a document under legal hold).
**Dev only** (`DEV_CLOCK=1`): `POST /api/v1/dev/gc {graceHours?: 0}` runs it now -> `{status, graceHours, deleted, bytes, skippedShared, skippedHeld, skippedRace, error}`; `pnpm demo:gc --grace=0` calls it. The route does not exist (404, not in OpenAPI) without `DEV_CLOCK=1`.

## 7. Errors and codes

| Status | Code | When |
|---|---|---|
| 410 | `DISPOSED` | content read or mutation of a disposed document |
| 422 | `CONFIRMATION_MISMATCH` | approve with a wrong confirmation |
| 422 | `RECORD_RULE_FAILED` | create a batch with nothing eligible (`skipped[]` in the problem) |
| 409 | `INVALID_TRANSITION` | approve or reject a batch that is not `pending_approval` |
| 409 | `CONFLICT` | a document got into another open batch meanwhile; download of an export not ready |
| 400 | `VALIDATION_FAILED` | unknown document ids, bad cursor, neither or both of `documentIds` and `all` |
| 412 | `VERSION_CONFLICT` | stale `If-Match` on approve/reject |

`actions.*.reason.code` is now `LEGAL_HOLD_ACTIVE | RECORD_FROZEN | DISPOSED`.

## 8. Audit actions, jobs, config

Audit: `retention.swept`, `disposition_batch.created|approved|rejected|executing|done|partially_failed`, `document.disposition_due`, `document.disposed`, `document.disposition_certificate_downloaded`, `audit.export_requested|export_downloaded`, `audit.verified`, `dev.gc_run`.
Queues (all per tenant): `disposition.execute`, `retention.sweep` (cron), `audit.export`; finished exports are pruned by the daily `audit.anchor` job.
Env: `DISPOSITION_SWEEP_CAP` (500), `DISPOSITION_SWEEP_CRON` (`0 2 * * *`). `pnpm demo:clock` accepts years: `+8y` (a year is 365.25 days).

## 9. Known gaps

- `review` and `transfer` schedule actions are not executed (not listed as due).
- The due list does not filter by ACL; the certificate is Latin-1 only.
- Saved-search hold scopes are only materialised, so a document a hold covers only through a saved search that was not reconciled yet is not seen as held by the executor (folder and document scopes are evaluated live).
- Exports keep the CSV in the database row (cap 200k rows, 24 h).

## 10. UI (UI stream)

Screens, all through the generated client (no hand-typed shapes):

| Screen | Route | Notes |
|---|---|---|
| S20 Retention due | `/records/due` (`records.manage`) | `GET /retention/due` (state all/eligible/held, name search, "Load more"), totals line, rows with schedule, start and due date, Record / Legal hold pills and the exclusion reason ("Under legal hold: Case 2026-17"); select rows, **Create disposition batch (N)** (`POST /dispositions {documentIds}`), **Create batch from all eligible** (`{all:true}`); `skipped[]` and the 422 `RECORD_RULE_FAILED` skipped list are shown; **Run sweep (dry run)** dialog |
| S21 Dispositions | `/records/dispositions[/:batchId]` (`records.manage` or `records.dispose_approve`) | batch table, detail (items, log who/when/what), **Approve** (type the code, button disabled until it matches, server 422 `CONFIRMATION_MISMATCH` shown inline), **Reject** (reason required); polls every 2 s while approved/executing |
| Disposed document | `/documents/:id` | status pill "Disposed" in Browse and the viewer; the viewer is replaced by the stub (`GET /documents/{id}/disposition`) with **Certificate of destruction** (fetch of `/disposition-certificate`, saved as a PDF); every action disabled with "Disposed: content destroyed" (`reasonText` handles `DISPOSED`) |
| A8 Audit explorer | `/admin/audit` (`audit.read`; export needs `audit.export`) | filters (actor via `/principals`, action with prefix hint, resource type/id, from/to), virtualized `DataTable`, cursor paging (`limit=200`, "Load more"), event drawer (fields + JSON), **Export CSV** (202, polls `/audit/exports/{id}`, downloads), **Verify chain** |

Nav: Records > Retention due, Disposition; Admin > Audit (permission gated). i18n en/fr/ar under `records.dueList.*`, `records.disp.*`, `records.stub.*`, `audit.*`.
Mocks (`dms.mock.sample=phase15`, clock 8 years ahead unless `dms.mock.clockYears` is set): `packages/api-client/src/mocks/phase15*.ts` (execution advances one step per read: approved, executing, done).
Known gaps: `apiFetch` returns text, so PDFs and CSV are fetched with plain `fetch` (session cookie) and saved; the audit actor filter lists users only; no jump-to-document from a batch item; the browser demo is typechecked but needs the live stack to run.
