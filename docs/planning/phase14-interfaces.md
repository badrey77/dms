# Phase 14 interfaces: retention and legal holds (CORE contract for the UI stream)

Status: implemented by the CORE stream (T14.01 to T14.04, T14.90). Migration `0035_retention_legal_holds.sql`. Schemas in `packages/contracts/src/records.ts` and
`records-shared.ts`; generated client in `@dms/api-client` (tags `records`, `documents`, `folders`). Pure rules in `@dms/domain/retention`. Decisions: D-25.

Screens: A7 Admin retention (+ impact preview), S23 Records tab, S22 Legal holds, "Legal hold" pills, disabled actions with reasons.

## 1. Permissions and rights

| Who | What |
|---|---|
| `records.manage` (system role **Records manager**) | schedules CRUD, assignments to templates and folders, impact preview |
| `records.legal_hold` (same role) | legal holds CRUD, release, held items |
| right `manageRecords` on the document (the `owner` preset has it; `editor` does not) | declare record, assign a schedule to that document (also needs `records.manage`) |
| `READ_META` on the document | `GET /documents/{id}/records` |

`admin` does **not** hold the records permissions. A missing permission is `403 PERMISSION_REQUIRED`; no `READ_META` on a document is 404.
The Records manager role comes from `GET /api/v1/me` (`permissions`): show the Records entries in the nav when it has `records.manage` or `records.legal_hold`.

## 2. Retention schedules (A7)

| Route | Notes |
|---|---|
| `GET /retention-schedules?q&limit&cursor` | by code; `assignments: {templates, folders, documents}` |
| `POST /retention-schedules` | `{code, name, description?, trigger: created\|filed\|declared\|event, period: "P7Y" \| periodParts: {years, months, days}, action: destroy\|review\|transfer, approvalRequired}` -> 201, `ETag`. Code is unique case-insensitively (409 `NAME_CONFLICT`), 400 for a bad period |
| `GET /retention-schedules/{id}` | one |
| `PATCH /retention-schedules/{id}` | `If-Match`; the code is permanent. A trigger or period change recomputes the documents on the schedule |
| `DELETE /retention-schedules/{id}` | 204; 409 `CONFLICT` (`assignments` counts in the problem) while it is assigned |
| `GET /retention-schedules/{id}/assignments` | `{items: [{targetType: template\|folder\|document, targetId, targetName, targetPath, createdAt}]}` (templates have no `createdAt`: 1970) |
| `POST /retention-schedules/{id}/assignments` | `{targetType, targetId}` -> 201 `{..., replacedScheduleId, recomputeQueued}`. One schedule per target; assigning replaces. 400 for an unknown target, 422 `RECORD_RULE_FAILED` for a retired template, 403 without `manageRecords` on a document |
| `DELETE /retention-schedules/{id}/assignments/{targetType}/{targetId}` | 204, 404 when not assigned there |
| `POST /retention-schedules/{id}/impact` | body `{targetType, targetId}`; writes nothing (see below) |

Period: the UI shows years/months/days (`periodParts`); `period` is the ISO 8601 string (`P7Y`, `P1Y6M`, `P90D`). No weeks or time part.

**Resolution** (per document): the schedule assigned to the document, else the nearest folder assignment (own folder first, then ancestors), else the template's. `retention.source`
says which (`document`, `folder` with the folder id and display path, `template`).

**Impact preview** `RetentionImpact`: `inScope` (documents under the target), `affected` ("affects ~N documents": would get this schedule and do not have it yet), `changing` (of those, they have another
schedule today), `overridden` (kept on a nearer assignment: a document assignment, or a deeper folder; for a template, any folder assignment), `unchanged` (already on this schedule), and a `sample` of 10 affected documents
(`id, name, folderPath, currentScheduleCode`). `inScope = affected + overridden + unchanged`. Trashed and disposed documents are not counted.

**Recompute**: assigning or unassigning recomputes the scope **inside the request** up to 2000 documents (`recomputeQueued: false`); a bigger scope queues the `retention.recompute` job (`recomputeQueued: true`, the
due dates appear within seconds). The worker also recomputes a document after `document.captured|filed|activated|moved|restored|template_changed|record_declared` and a subtree after `folder.moved` (outbox consumer `records`).
Recompute is idempotent and never changes `updatedAt` or the ETag.

## 3. Documents: record state, holds and disabled actions (S23, pills, lists)

Every **document** representation (`Document`, and the list items of `GET /folders/{id}/children`, `GET /documents`, search hits, recent documents) now carries:

```jsonc
{
  "legalHold": true,                                   // unchanged boolean: true iff holds is not empty
  "holds": [{ "id": "…", "name": "Case 2026-17" }],    // active holds only
  "isRecord": false,                                   // declared record (status "retained" or later)
  "actions": {                                         // lifecycle guards, independent of the ACL
    "delete":         { "allowed": false, "reason": { "code": "LEGAL_HOLD_ACTIVE", "holds": [{ "id": "…", "name": "Case 2026-17" }] } },
    "checkOut":       { "allowed": true,  "reason": null },
    "checkIn":        { "allowed": true,  "reason": null },
    "editContent":    { "allowed": true,  "reason": null },
    "editMetadata":   { "allowed": true,  "reason": null },
    "redact":         { "allowed": true,  "reason": null },
    "restoreVersion": { "allowed": true,  "reason": null }
  }
}
```

**The disabled-reason shape**: `actions.<action>.reason` is `null` or `{code: "LEGAL_HOLD_ACTIVE", holds: [{id, name}]}` or `{code: "RECORD_FROZEN"}`. These are **codes plus parameters**: translate them (en/fr/ar), for
example `LEGAL_HOLD_ACTIVE` -> "Under legal hold: {names}", `RECORD_FROZEN` -> "Record: content frozen". An action is enabled when the right is in `rights` **and** `actions.<action>.allowed`. A hold blocks **delete only**
(content can still change); a record blocks everything listed, delete included (when both apply, delete reports the hold). `rights` keeps its overlay semantics: a retained document has no `editContent`, `editMeta` or `delete` in `rights`.

Mutating a guarded path answers **409** with the same codes in the problem body: `{code: "RECORD_FROZEN", detail: "Record: content frozen", action: "content"|"metadata"|"delete"}` or
`{code: "LEGAL_HOLD_ACTIVE", detail: "Under legal hold: Case 2026-17", holds: [{id, name}]}`. The guard runs before the rights check, so a reader without edit rights also gets the 409 (they can see why).

**Guarded paths** (all covered by `apps/api/src/phase14.int.test.ts`):

| Path | Record | Hold |
|---|---|---|
| `DELETE /documents/{id}` (trash; also bulk operations, which call it) | RECORD_FROZEN | LEGAL_HOLD_ACTIVE |
| `POST /documents/{id}/checkout`, `/checkin` (and the ingest registration of a checked-in version) | RECORD_FROZEN | no |
| `POST /documents/{id}/versions/{n}/restore` | RECORD_FROZEN | no |
| `PATCH /documents/{id}` (rename), `POST /documents/{id}/move` | RECORD_FROZEN | no (a held document may move and stays held) |
| `PUT /documents/{id}/metadata`, `/template`, `/tags`, links add and remove | RECORD_FROZEN | no |
| `POST /documents/{id}/annotations` with `type: redaction`, change or delete of a redaction mark, `POST /documents/{id}/versions/{n}/redactions/apply` | RECORD_FROZEN | no |
| Blob GC | never touches a blob a version references; a held or record document keeps its versions | |

There is no purge job, no version delete and no version prune in the code base yet: Phase 15's executor must call `assertDocumentGuard(trx, doc, 'delete')` (exported from `@dms/core`) after its `FOR UPDATE`
and skip held documents (`activeHoldsOf`). Highlights, comments and other non-redaction annotations stay allowed on a record. ACL changes stay allowed.

Folder children, `GET /documents` and search hits: `holds` lists the **materialised** holds (see §5), so a document that entered a held folder a moment ago shows the pill within seconds (the consumer) while the
single-document routes already refuse its deletion (they evaluate folder and document scopes live).

## 4. Records tab (S23) and declare

`GET /documents/{id}/records` (READ_META) -> `DocumentRecords`:

```jsonc
{ "documentId", "status", "isRecord", "declaredAt", "declaredBy": {id, displayName, email}|null,
  "retention": null | { "schedule": {id, code, name, trigger, period, action, approvalRequired},
                        "source": {"type": "document|folder|template", "id", "name"},   // folder name is the display path
                        "startAt": ISO|null, "dueAt": ISO|null,                           // null while the trigger has not happened
                        "awaitingTrigger": boolean, "computedAt": ISO|null },
  "holds": [{id, name}], "actions": {…as above…},
  "canDeclare": boolean,   // manageRecords + status active + not yet a record
  "canAssign": boolean }   // records.manage + manageRecords
```

`POST /documents/{id}/declare-record` body `{reason?}` (optional, `If-Match` checked when sent) -> 200 `Document` (+`ETag`), status `retained`, `isRecord: true`, `lock: null`. 409 `INVALID_TRANSITION` when the document is not `active`
(in a workflow, in capture ...), 409 `DOCUMENT_LOCKED` when someone else has it checked out (the caller's own checkout is released), 403 without `manageRecords`. Idempotent. Audited `document.record_declared`.
**There is no undeclare**: a record leaves the retained state only through disposition (Phase 15, `disposition_pending -> retained` on rejection).

Retention triggers: `created` = `createdAt`, `filed` = first time the document was filed, `declared` = declaration time (the Clock of Phase 13), `event` = stub (the clock never starts: `awaitingTrigger: true`).
`dueAt = startAt + period` (UTC calendar arithmetic, month ends are clamped). The due date is absolute: `pnpm demo:clock +8y` moves "now", not `dueAt`.

## 5. Legal holds (S22)

| Route | Notes |
|---|---|
| `GET /legal-holds?status&limit&cursor` | newest first |
| `POST /legal-holds` | `{name, description?, scope}` -> 201 with `itemCount` already materialised. 400 `VALIDATION_FAILED` for unknown scope items (`errors[]`), 409 `NAME_CONFLICT` for an active hold of the same name (case-insensitive) |
| `GET /legal-holds/{id}` | `scope` and `scopeLabels` (folder name and display path, saved-search name, document name) for the scope builder |
| `PATCH /legal-holds/{id}` | `If-Match`; name, description, scope. A scope change drops items that left the scope and adds new ones. 409 for a released hold |
| `POST /legal-holds/{id}/release` | `{reason}` required (400), `If-Match` optional; audited; documents held by no other active hold become deletable |
| `GET /legal-holds/{id}/items?limit&cursor` | `{items: [{documentId, name, folderPath, status, source: folder\|search\|document, addedAt}], total, hidden, nextCursor}`: only documents the caller may read are listed; `total` counts all, `hidden` those not readable |
| `POST /legal-holds/{id}/reconcile` | re-materialise now (add-only) -> `{queued: false, items}` |

`scope`: `{folders: [{id, recursive: true}], searches: [{id}], documents: [uuid]}` (at least one entry in total). Saved searches run **as the system** (rights ignored) so a hold covers documents its creator cannot read.

**Materialisation** (`legal_hold_item`, plus the derived `document.legal_hold`): synchronously on create, update and `/reconcile`; by the worker (`holds.reconcile`, every 5 minutes, add-only) and by the `records` consumer
for the document of each captured/filed/activated/moved/restored event. A document that leaves a held folder **stays held** until the hold is released. Saved-search scopes are materialised only (a new match is picked up by
the periodic job or `/reconcile`); folder and document scopes are also evaluated live by the guards. Released holds keep their items (history) but no longer hold anything.

## 6. Errors and codes

| Status | Code | When |
|---|---|---|
| 409 | `RECORD_FROZEN` | a guarded path on a record |
| 409 | `LEGAL_HOLD_ACTIVE` (+ `holds[]`) | delete of a held document |
| 409 | `NAME_CONFLICT` | duplicate schedule code or active hold name |
| 409 | `CONFLICT` | deleting an assigned schedule |
| 409 | `INVALID_TRANSITION` | declare a non-active document; change or release a released hold |
| 422 | `RECORD_RULE_FAILED` | assigning to a retired template |
| 400 | `VALIDATION_FAILED` | bad period, unknown target or scope item |

## 7. Audit actions

`retention_schedule.created|updated|deleted|assigned|unassigned|impact_previewed`, `document.record_declared`, `legal_hold.created|updated|released|reconciled`. Recompute and automatic reconcile are not audited.

## 8. Jobs and events

- Queues: `retention.recompute` (payload `{scope: {kind: document|folder|template|schedule|all, id?}}`, batches of 1000), `holds.reconcile` (tenant cron every 5 minutes, optional `{holdId}`).
- Outbox consumer `records` (events above), handled by `RecordsJobs` in the worker.
- No new outbox event types. Declaring emits the existing `document.record_declared`.

## 9. Notes for Phase 15

`document.retention_schedule_id`, `retention_source`, `retention_source_id`, `retention_start_at`, `disposition_due_at`, `retention_computed_at`, `declared_at`, `declared_by`, `filed_at` are the due list's inputs
(`idx document_retention_due_idx (tenant_id, disposition_due_at)`). The executor must lock the document `FOR UPDATE`, re-check `activeHoldsOf(...)` and `is_record`/status, and may only delete `document_version` rows as `dms_records`.
Plans were checked with `EXPLAIN` on the test database (forced RLS hides planner statistics, so `enable_seqscan = off` on small data): the held-items page walks `legal_hold_item_hold_idx` (keyset on
`added_at, document_id`) and joins `document_pkey`; the folder-scope filters use `document_folder_idx`; on 3-row tables the planner chose `folder_acl_idx` for the `path <@` filter instead of the gist `folder_path_idx`
and `legal_hold_item_hold_idx` for the per-document hold probe instead of `legal_hold_item_document_idx` (the right index exists; not measured at scale).
