# Phase 3 interfaces (CORE)

Status: DRAFT by the CORE stream (T3.01–T3.04, T3.90). PIPE (T3.20–T3.23) and UI (T3.40–T3.43) add their own
sections at integration. `packages/contracts/openapi.json` stays the contract for HTTP shapes; the Zod sources are in
`packages/contracts/src/{phase3,iam,phase1/index}.ts`.

## 0. Coordination rules

- **Migrations.** CORE uses `0017`–`0029`. **PIPE uses `0030`+.**
- No new error codes. Every mutating route keeps `@Audited(...)` (reflection test).
- CORE owns `contracts/src/phase3.ts`; PIPE owns `contracts/src/content/**` and `core/src/ingest/**`.

## 1. Model changes (migration 0017)

| Table / column | What |
|---|---|
| `document_version.restored_from_version_no` | `int NULL`: the version a `source = 'restore'` version copies (null otherwise) |
| `recent_document (tenant_id, id, user_id, document_id, last_version_no, viewed_at)` | one row per user and document, unique `(tenant_id, user_id, document_id)`; touched by every content view/download (throttled 60 s per user and document per API instance); the newest 200 rows per user are kept |
| `user_preference (tenant_id, id, user_id, prefs jsonb, row_version, updated_at)` | one row per user (unique `(tenant_id, user_id)`); `prefs` holds only the values the user changed |

All three tables are tenant-owned with forced RLS and composite FKs.

## 2. HTTP endpoints (under `/api/v1`)

### 2.1 Restore a version as new (T3.01)

`POST /documents/{id}/versions/{n}/restore`

| | |
|---|---|
| Needs | `editContent` on the document (after overlays); status that accepts versions (`canAddVersion`: not in capture, trashed, record…) |
| Headers | `If-Match: W/"<document rowVersion>"` **required** (428 / 412); `Idempotency-Key` optional (replays the stored 201) |
| Body | `RestoreVersion { comment?: string ≤ 2000 }` (optional; default comment `Restored from v<n>`) |
| Success | **201** `Document` (its `currentVersion` is the new version n+1, `source: "restore"`, `restoredFrom: n`), `ETag`, `Location: /api/v1/documents/{id}/versions/{n+1}` |
| Errors | 403 `ACL_DENIED`; 404 (`NOT_FOUND`, also for an unknown version n); 409 `DOCUMENT_LOCKED` (checked out by someone else, body has `lock`); 409 `INVALID_TRANSITION`; 412 `VERSION_CONFLICT`; 428 `PRECONDITION_REQUIRED` |

Semantics: synchronous, one transaction. The new version points at **the same blob** as v n (same mime, size, file
name, page count); history is never altered. The caller's own checkout is kept (restoring while checked out by
yourself is allowed). Page rows and renditions of v n are copied to n+1 (same blob, so same pages, page images, text)
through `VERSION_CONTENT_PORT` (§4), so the viewer works on n+1 immediately. Audit `document.version_restored`
(`versionNo` = n+1, details `{from: n, comment}`), event `document.version_created` (`source: "restore"`,
`restoredFromVersionNo: n`, `ingestJobId: null`).

`DocumentVersion` gains **`restoredFrom: number | null`** (every endpoint that returns versions).

### 2.2 Recent documents and checked out by me (T3.02)

| Method + path | Needs | Success |
|---|---|---|
| `GET /me/recent-documents?limit=1..50 (default 20)&cursor` | authenticated | 200 `RecentDocumentsPage { items: RecentDocument[], nextCursor }`, most recent first |
| `GET /documents?checkedOutBy=me&cursor&limit` | authenticated (rows filtered by READ_META) | 200 `DocumentListPage` (exists since Phase 2), by name |

`RecentDocument` = `DocumentListItem` (D-16 list fields + `folderId`, `folderPath`) + **`lastViewedAt`** (ISO) +
**`lastVersionNo`** (the version last viewed, or null). Rows are filtered by the caller's **current** rights
(READ_META through the ACL, capture visibility as in `GET /documents`); trashed and deleted documents are left out.
A "view" is any content read that CORE's `DocumentAccessService.recordView` / `recordDownload` sees: page images
(not thumbnails), `…/content?disposition=inline`, page text, downloads.

### 2.3 Preferences (T3.03)

| Method + path | Needs | Success |
|---|---|---|
| `GET /me/preferences` | authenticated | 200 `Preferences` + `ETag: W/"<rowVersion>"` (0 before the first change) |
| `PATCH /me/preferences` | authenticated; `If-Match` optional (412 when stale) | 200 `Preferences` + ETag. Body `PreferencesPatch` (deep partial; nested objects are merged, `null` resets a key to its default); unknown keys → 400 `VALIDATION_FAILED` |

`GET /me` also returns `preferences` (same shape).

```ts
Preferences = {
  density: 'comfortable' | 'compact',            // default 'comfortable'
  theme: 'light' | 'dark' | 'system',            // default 'light'
  language: 'en' | 'fr' | null,                  // default null = browser language
  dateFormat: 'locale' | 'iso',                  // default 'locale'
  viewer: {
    defaultMode: 'pages' | 'text' | 'both',      // default 'pages'
    thumbnails: boolean,                         // default true
    zoom: 'fit-width' | 'fit-page' | 'actual',   // default 'fit-width'
  },
  browse: {
    view: 'table' | 'thumbnails',                // default 'table'
    columns: string[] | null,                    // default null = the grid's defaults; ≤ 20 ids
  },
}
```

Audit `user.preferences_updated` (details `{keys: [changed top-level keys]}`); no event.

### 2.4 Perf smoke (T3.04)

`pnpm --filter @dms/api perf:smoke` (Testcontainers Postgres, not the demo stack): 100k documents in one folder tree,
measures `GET /folders/{id}/children` and `GET /documents/{id}` through the Nest app. Targets: children p95 < 200 ms,
GET document p95 < 100 ms. Results and any index added are listed in §6.

## 3. Events (`packages/contracts/src/events/repository.ts`)

`document.version_created` v1 payload gains optional **`restoredFromVersionNo: number`** (only for `source: "restore"`).

## 4. Ports

- **`VERSION_CONTENT_PORT`** (`@dms/core` `repository/version-content.port.ts`):
  `copyDerived(trx, { fromVersionId, toVersionId }): Promise<{ pages: number; renditions: number }>`. CORE calls it
  inside the restore transaction. The binding (`VersionContentCopier`, `core/src/content/version-content-copier.ts`,
  provided by `RepositoryModule` because it needs nothing but the transaction; `pipe.module.ts` is untouched) copies
  every `page` row and every `rendition` row of the source version (all columns except `id`, `version_id`,
  `created_at`, read from the catalog, so PIPE columns added in 0030+ follow). PIPE may rebind the token if lazy
  renditions (T3.22) want something else (e.g. copy only pages).
- **Recent documents**: `DocumentAccessService.recordView` / `recordDownload` (what PIPE's content reads already call
  through `PipeAccessPort`) now also touch `recent_document`. PIPE's new `…/pages/{n}/text` read should call
  `recordView` like page images do, so text views count as recent.

## 5. Audit actions (new)

`document.version_restored`, `user.preferences_updated`.

## 6. Demo data (`pnpm demo:phase3`, T3.90)

Builds on `pnpm demo:phase2` (same reset and seed), then:
- generates `tools/demo/fixtures/annual-report-120p.pdf` (120 pages of real text, "revenue" on several pages) with
  `tools/demo/fixtures/generate.mjs`, and ingests it as **"Annual report"** into `Finance` (alice's area);
- makes sure `ACME INV-4471` (Finance/Invoices 2026) has v1 and v2 (v2 = `invoice-acme-v2.pdf` checked in by alice).

`pnpm demo:verify 3` runs the API probes and, when present, the UI's `apps/web/e2e/phase3.demo.ts`.

## 7. Known gaps

(filled in at the end of the step)
