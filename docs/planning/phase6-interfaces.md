# Phase 6 interfaces (Annotations, stamps, bulk operations, version metadata)

Written by the CORE stream for the UI stream. Source of truth for shapes: `packages/contracts/src/annotations.ts`,
`operations.ts` and the generated `packages/api-client` (hooks and zod schemas for every route below; handwritten
wrappers and MSW mocks for Phase 6 are not written yet).

## 0. Conventions

- Geometry (D-19, ui.md §3): `{page, x, y, w, h}` normalized 0-1 in the **unrotated** page space of a version (origin
  top-left); `w, h > 0`, `x + w <= 1`, `y + h <= 1`. Highlights add `rects: [{x,y,w,h}]` (1-200, one box per text line,
  all on `page`); `{page,x,y,w,h}` is then the bounding box. `page` must not exceed the version's page count when it is
  known (400 `VALIDATION_FAILED`, `errors[0].path = "geometry.page"`).
- Colours are lowercase `#rrggbb`.
- `ETag: W/"<rowVersion>"` on `POST`, `GET one` and `PATCH` of annotations and stamps. `PATCH` needs `If-Match`
  (428 without, 412 when stale). `DELETE` needs none.
- Dates are ISO 8601 with offset. Errors are problem+json with the stable `code` (§8).

## 1. Annotation shape

```
Annotation {
  id, documentId, versionNo, page,            // page = geometry.page
  type: highlight | note | stamp | rectangle | redaction,
  status: active | pending | applied,          // redaction: pending (D-18); applied is Phase 11 and immutable
  geometry: {page,x,y,w,h, rects?},
  payload,                                     // by type, see below
  color: string | null,
  author: {id, displayName, email} | null,
  canEdit: boolean,                            // for the caller: author or manageAcl, plus annotate (redact for redactions), current version
  createdAt, updatedAt, rowVersion
}
```

| type | payload on create | payload returned |
|---|---|---|
| highlight | `{text?}` (the quoted text, <= 5000) | same |
| note | `{text}` (1-5000) | same |
| stamp | `{stampId}` | `{stampId, label, color}` (snapshot: renaming or deleting the stamp does not change it) |
| rectangle | none | `{}` |
| redaction | `{reasonCode, comment?}`; `reasonCode` in `pii, financial, health, legal, confidential, other` | same |

`rects` is only accepted on highlights (400, `geometry.rects`). `payload` errors use paths `payload.*`. A PATCH
without `geometry` keeps the stored geometry (rects included); a PATCH with `geometry` replaces it whole, so the web
client does not move or resize highlights.

## 2. Annotations API (T6.01)

| Route | Rights | Notes |
|---|---|---|
| `GET /documents/{id}/annotations?version=&type=&page=` | `readContent` | default current version; `type=note,highlight` (comma list); reading order (page, creation); max 2000. Response `{versionNo, isCurrent, items[]}`. 404 for an unknown version or when the caller cannot read the document |
| `POST /documents/{id}/annotations?version=` | `annotate`; **redaction needs `redact`** (not `annotate`) | body `{type, geometry, color?, payload?}`; 201 + `ETag` + `Location`; redactions are stored `pending`. Only the current version: `version=n` of an older one is 409 `VERSION_NOT_CURRENT`. Max 5000 per version (422 `QUOTA_EXCEEDED`) |
| `GET /documents/{id}/annotations/{aid}` | `readContent` | one annotation + `ETag` |
| `PATCH /documents/{id}/annotations/{aid}` | see below | flat body `{geometry?, color? (null clears), payload?}`; the type never changes; the payload must fit the stored type (400) |
| `DELETE /documents/{id}/annotations/{aid}` | see below | 204 |

**Edit/delete rule.** The caller must hold `annotate` (`redact` for a redaction) on the document **and** be the
author or hold `manageAcl` on the document. Otherwise 403 `ACL_DENIED` (audited as `annotation.access_denied`).
Statuses/overlays of the document apply (a trashed or disposed document loses `annotate`). A mark with
`status = applied` is immutable (409 `INVALID_TRANSITION`). Older versions are read-only (409 `VERSION_NOT_CURRENT`).
`canEdit` mirrors this rule so the UI can disable controls; the server remains the authority.

A new version (check-in or restore) starts **without** annotations (D-19); annotations of older versions stay
readable with `?version=n` (`isCurrent = false`, every `canEdit = false`).

Audit: `annotation.created` / `annotation.updated` / `annotation.deleted` (resource `annotation`, with `documentId`
and `versionNo`; redactions record the `reasonCode`). Outbox events (thin, aggregate = annotation id, `documentId` in
the envelope): `annotation.created|updated|deleted` with `{annotationId, documentId, versionId, versionNo, type, page}`.

Query plan: the list is served by `annotation_version_idx (tenant_id, version_id, page_no, created_at, id)`;
`apps/api/src/phase6.int.test.ts` loads 6000 annotations over 60 versions, ANALYZEs as the owner (forced RLS hides
statistics from `dms_api`) and asserts the plan uses the index and has no Seq Scan.

## 3. Stamps (T6.02)

| Route | Rights |
|---|---|
| `GET /stamps` | any signed-in user; `{items: Stamp[]}` by `sortOrder`, label |
| `POST /stamps` `{label (1-40), color, sortOrder?}` | `admin.stamps`; 201; 409 `NAME_CONFLICT` (label unique, case-insensitive) |
| `PATCH /stamps/{id}` `{label?, color?, sortOrder?}` + `If-Match` | `admin.stamps` |
| `DELETE /stamps/{id}` | `admin.stamps`; stamped annotations keep their snapshot |

`Stamp {id, label, color, sortOrder, createdAt, updatedAt, rowVersion}`. New permission **`admin.stamps`**
(catalogue `PERMISSIONS`, given to the `admin` system role, SQL seed `app_seed_tenant_iam` in migration 0022; existing
tenants are upgraded by the migration). Every tenant is seeded with APPROVED (#1f8a4c), REJECTED (#c0392b), PAID
(#2563eb) and CONFIDENTIAL (#b45309) by `app_seed_tenant_stamps()` (called from the IAM seed, so provisioning and test
tenants get them). Audit: `stamp.created|updated|deleted`.

## 4. Bulk operations (T6.03)

`POST /operations` body `{type: move | trash, documentIds[1..500], targetFolderId?}` (`targetFolderId` required for
`move`, forbidden for `trash`; duplicates are dropped). **202** `{id, status: "queued"}` + `Location`. The operation
and its items are stored and the `operation.run` pg-boss job is enqueued in the same transaction; the worker
(`apps/worker/src/jobs/operations.job.ts`) runs each item **as the requester** (principal rebuilt from the user's
current groups and roles) through `DocumentsService.move` / `trash` with `If-Match: *`: rights, checked-out
documents, legal hold, records and statuses are exactly the single-route rules, and every item is audited as the
single route does (`document.moved`, `document.trashed`), plus `operation.created` and `operation.completed`.
A deactivated requester fails every item with `FORBIDDEN`. The job is safe to retry (done items are skipped).

For `move` the target folder is checked up front (404 / 403 on `POST`); everything else is per item.

`GET /operations/{id}` (only the requester; 404 for anyone else, also administrators and other tenants):

```
Operation { id, type, status: queued|running|done|partial|failed, targetFolderId,
            counts: {total, done, failed, pending},
            items: [{documentId, status: pending|done|failed, errorCode, message}],   // in request order
            createdAt, startedAt, finishedAt }
```

`done` = all items done, `partial` = some failed, `failed` = all failed. `errorCode` is the code of the single route
(`NOT_FOUND` for a document the requester cannot read, `ACL_DENIED`, `LEGAL_HOLD_ACTIVE`, `DOCUMENT_LOCKED`,
`INVALID_TRANSITION`, `INVALID_MOVE`, `NAME_CONFLICT`, `INTERNAL`). Poll every 500 ms-1 s until the status leaves
`queued`/`running` (the counts update after each item, so a progress toast can use `done + failed` of `total`).

## 5. Metadata as of a version (version compare, S6)

`GET /documents/{id}/versions/{n}/metadata` (READ_META) returns `VersionMetadata`: `DocumentMetadata` (template, values by
field key, tags, users, ...) plus `versionNo`, `asOf` (the version's creation time), `reconstructed: true` and
`fieldLabels` (key -> label from that version's template, for every key in `values`). It is the
current metadata with every metadata, template and tag change audited **after** the version was created undone,
newest first (so it needs the audit trail; there is no snapshot per version). Values only cover the fields of the
template the document had then. Differences in `updatedAt`/`updatedBy`/`metadataVersion` are those of today. Compare
two versions by fetching both and diffing `values`, `tags` and `template` client-side. No ETag.

## 6. Rights summary

| Action | Needs |
|---|---|
| list / read annotations of any version | `readContent` |
| create highlight, note, stamp, rectangle | `annotate` |
| create redaction mark | `redact` |
| edit / delete | author or `manageAcl`, and `annotate` (`redact` for marks) |
| stamp CRUD | `admin.stamps` |
| bulk operation | signed in; per item the single route's rights |

## 7. Isolation

All new routes are 404 across tenants (the isolation suite enumerates the OpenAPI; `tools/isolation/checks/annotations.mjs`
adds annotation, stamp, operation and version-metadata probes). `createStamp` and `createOperation` are skipped in
the generic loop (they take no tenant-scoped input); the module covers them. Tables `stamp`, `annotation`,
`operation`, `operation_item` are tenant-owned with forced RLS.

## 8. Errors

| Code | Status | When |
|---|---|---|
| `VALIDATION_FAILED` | 400 | geometry, payload, page beyond the version, unknown stamp, `rects` on a non-highlight |
| `ACL_DENIED` | 403 | missing `annotate` / `redact`, or editing someone else's annotation without `manageAcl` |
| `PERMISSION_REQUIRED` | 403 | stamp writes without `admin.stamps` |
| `NOT_FOUND` | 404 | document or annotation not readable, unknown version, operation of someone else |
| `VERSION_NOT_CURRENT` (new) | 409 | write on a version that is not current |
| `INVALID_TRANSITION` | 409 | edit or delete of an `applied` redaction |
| `NAME_CONFLICT` | 409 | duplicate stamp label |
| `VERSION_CONFLICT` / `PRECONDITION_REQUIRED` | 412 / 428 | stale or missing `If-Match` |
| `QUOTA_EXCEEDED` | 422 | more than 5000 annotations on a version |
| `SERVICE_UNAVAILABLE` | 503 | `POST /operations` while the job queue is down |

## 9. Demo data (`pnpm demo:phase6`, T6.90)

See `docs/demo/phase-6.md`. ACME INV-4471 (Finance / Invoices 2026) has v1 and v2 and a text layer with "Total" and the
IBAN on page 3 (`FR76 3000 6000 0112 3456 7890 189`); alice (Finance Owner) can annotate and redact; folders
**Finance / To file** (3+ movable documents) and **Finance / Archive 2026** (target); the four default stamps. bob is a
Viewer of INV-4471 (read-only annotations).

## 10. Known gaps

- No redaction apply / burn-in (`POST .../redactions/apply`, `REDACTION_PENDING` content gating): Phase 11 (D-18). Marks
  stay `pending`; `applied` is reserved and immutable.
- `?version=` on `GET` returns annotations of an old version, but the list is not paginated (max 2000 per call).
- No search-and-redact across pages, no annotation comments/replies, no freehand.
- Version metadata is reconstructed from the audit trail, not snapshotted: metadata written outside the API before
  audit existed for a document is not undone.
- Handwritten api-client wrappers (`packages/api-client/src/phase6/`) and MSW mocks are not written; the generated
  endpoints and zod schemas are complete.
- `tools/isolation/checks/annotations.mjs` and `tools/demo/phase6-probe.mjs` need the running demo stack; they were
  syntax-checked, not run, by the CORE stream (the user's stack was not touched). The same rules are covered by
  `apps/api/src/phase6.int.test.ts`.
