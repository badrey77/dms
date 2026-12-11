# Phase 3 interfaces

Status: **INTEGRATED** on `phase-3` (CORE T3.01–T3.04 and T3.90, PIPE T3.20–T3.23, UI T3.40–T3.43), demo verified on
the compose stack (`pnpm demo:phase3` + `pnpm demo:verify 3`). `packages/contracts/openapi.json` is the contract for
HTTP shapes; the Zod sources are in `packages/contracts/src/{phase3,iam,phase1/index}.ts` (CORE) and
`packages/contracts/src/content/{content-read,imaging}.ts`, `src/events/pipeline.ts` (PIPE). The web app uses the
generated model; §9 lists the thin hand-written wrappers that remain.

Sections: §1–7 CORE (restore, recent documents, preferences, perf smoke), §8 PIPE (text layer, page text, lazy
renditions, ranged streaming), §9 web app (viewer, find, download, restore, Home, Preferences), §10 integration
notes.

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

`pnpm perf:smoke` (`apps/api/src/perf/smoke.perf.test.ts`; Testcontainers Postgres, never the demo stack; not part of
`test` / `test:int`): 110,000 documents (100 folders × 1,000 + one folder of 10,000, 2% checked out), ANALYZE as the
owner, 300 timed requests each through the whole Nest app as a non-admin user whose rights come from a group ACL.

| Measure | p50 | p95 | Target |
|---|---|---|---|
| `GET /folders/{id}/children` (first pages of 1k folders + cursor walk of the 10k folder) | 11.7 ms | 43.7 ms | < 200 ms |
| `GET /documents/{id}` (random documents) | 8.4 ms | 10.8 ms | < 100 ms |
| `GET /documents?checkedOutBy=me` (2,200 locks!) + `GET /me/recent-documents` | 74.9 ms | 82.8 ms | (< 200 ms) |

No index was added. **Fix found by the smoke:** `GET /documents?checkedOutBy=me` took 3–30 s. Under FORCED RLS the
planner cannot use column statistics for non-leakproof predicates, estimates 1 row everywhere and scanned every
document per lock. It now reads the caller's locks first (`document_lock_holder_idx`) and filters documents by
primary key (`d.id = any(...)`). Other list queries that filter on a joined table should follow the same pattern.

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

`pnpm demo:verify 3` runs the cross-tenant probe, `pnpm test:isolation`, `tools/demo/phase3-probe.mjs` (restore,
recent documents, preferences, and the reading checks: 14 "revenue" hits in the text layer, restored text equal to
v1, `normalized_pdf` ranges, 416 past the end), then `apps/web/e2e/demo/phase3.demo.ts` in headless Chromium.

## 7. Known gaps

- **Recent documents throttle**: a user and document pair is written at most once per 60 s per API instance, so within
  a minute the order of two re-viewed documents can lag. Only the newest 200 rows per user are kept.
- **Restore copies derived rows** (`page`, `rendition`) through `VersionContentCopier`, including PIPE columns added
  later: `page.text_blob_sha256` and the `ocr_text` / `ocr_words` renditions come along, so a restored version has
  its text at once (int test in `phase3.int.test.ts`, demo probe on the stack). No `document.text_extracted` is
  emitted for the copy. Search projection (`search_page`, Phase 5) will need its own consumer of `document.version_created`
  (`source: restore`).
- **Preferences** have no per-tenant defaults (a tenant admin cannot set the default density yet), and `browse.columns`
  is not checked against the grid's column ids.
- **PIPE's page-text read calls `recordView`** (done: `ContentReadService.pageText`), so the Text view and Find
  count as views like page images, inline reads and `normalized_pdf`.

## 8. PIPE: text layer, page text, lazy renditions, reading API (T3.20–T3.23)

What PIPE adds for CORE and the web app: the sidecar text layer, page text in `normalize`, lazy single-flight
renditions, and the reading API that pdf.js and the Text view use. Demo steps that depend on it: 2 (120-page PDF,
page 1 in < 1.5 s), 3 (selectable text, find "revenue"), 4 (download, "downloaded" in Activity).

### 8.1 Sidecar `POST /text-layer` (T3.20)

`services/imaging`, schema files `text-layer-{request,response}.schema.json`, Zod `TextLayerRequest` /
`TextLayerResponse`. The sidecar reads the source from S3 and **returns** the text; it stores nothing.

```jsonc
// request
{ "source": { "bucket": "dms-primary", "key": "tenants/<t>/sha256/ab/cd/<sha>" }, "pages": [1, 2] }  // pages optional = all
// response
{
  "format": "pdf", "pageCount": 120,
  "pages": [
    { "pageNo": 1, "hasTextLayer": true, "truncated": false,
      "text": "Annual report 2026\nRevenue grew by 12% compared with 2025.",
      "words": [ { "t": "Annual", "x": 0.12101, "y": 0.06786, "w": 0.10274, "h": 0.02873 }, … ] }
  ],
  "engine": { "name": "dms-imaging", "version": "0.1.0;pdfium-…" }
}
```

- **Words.** pypdfium2 text page, in pdfium's reading order. A word is a run of non-whitespace characters;
  its box is the union of the loose glyph boxes. Boxes are mapped to the **displayed page** with
  `FPDF_PageToDevice`, so the crop box and `/Rotate` are applied. Values are fractions 0..1 with the origin at
  the top-left, rounded to 5 decimals.
- **Text.** `text` is `words[].t` joined in order: `" "` between words of one line and `"\n"` where pdfium
  starts a new line. So `text.replace(/\n/g, ' ').split(' ')` equals the list of word texts.
- **Raster sources** (TIFF, JPEG, PNG) and PDF pages without embedded text answer `hasTextLayer: false`,
  `text: ""`, `words: []`. OCR comes in Phase 8.
- **Caps.** Over-the-limit requests get `422 LIMIT_EXCEEDED`; per-page caps cut the page instead.
  - `IMAGING_MAX_TEXT_PAGES_PER_REQUEST`: 200 pages per request → otherwise 422.
  - `IMAGING_MAX_WORDS_PER_PAGE`: 10 000 words; and `IMAGING_MAX_TEXT_CHARS_PER_PAGE`: 100 000 characters.
    Past either cap the page is cut and returns `truncated: true`.
  - The usual source caps (bytes, pages, pixels) still apply.
- **Timeout.** `IMAGING_REQUEST_TIMEOUT_SECONDS` gives `504 TIMEOUT`. The extraction loop also checks the
  budget between pages, so the worker thread stops too.
- **Errors.** Same problem+json codes as `/render`: `404 SOURCE_NOT_FOUND`, `415 UNSUPPORTED_TYPE`,
  `422 CORRUPT_FILE` / `LIMIT_EXCEEDED` / `VALIDATION_FAILED`, `503`, `504`.
- **Tests** (`tests/test_text_layer.py`):
  - the golden text in `tests/corpus/text-golden.json`, with fixtures `text-2p.pdf`, `rotated.pdf`,
    `invoice-3p.pdf` and the images;
  - a geometry check: every word box covers dark pixels of the rendered `view` image, rotated page included;
  - the caps, determinism, the HTTP errors and the 504;
  - 120 pages in under 5 s.
- `python -m dms_imaging.schema_drift` is green and the Zod drift test (`imaging.test.ts`) covers both new
  schemas.

### 8.2 Page text in `normalize` (T3.21)

Text is stored per page as two **renditions** (D-15). The `rendition` table is tenant-owned with FORCED RLS.
Both live on the derived volume, content-addressed (`tenants/<t>/sha256/ab/cd/<sha>`):

| kind | Blob | Content type |
|---|---|---|
| `ocr_text` | the page text, UTF-8 (the `text` above) | `text/plain; charset=utf-8` |
| `ocr_words` | `{"v":1,"source":"text_layer","confidence":null,"truncated":false,"words":[{t,x,y,w,h}]}`, with fixed key order | `application/json` |

- **Identity.** Both kinds share `params_hash = TEXT_LAYER_PARAMS_HASH` (`paramsHash({v:1, source:'text_layer'})`),
  with `produced_by = 'imaging/text-layer'`.
- **Pages with no text** still get both renditions (empty text, `words: []`). That way "extracted, empty" is
  different from "never extracted".
- **`page.text_blob_sha256`.** It is set only for pages that have text, and it points at the `ocr_text` blob.
  It is the one place search reads page text from (backend-pipeline.md §3.3); read it through `ContentService`.
- **Flow.** `normalize` runs `inspect` → `to-pdf` (images) → render `view`+`thumb` for pages 1–3 → `/text-layer`
  in batches of 100 pages (PDF only; images get empty pages without a call) → blob writes (8 in parallel, an
  existing object is skipped). All rows go in the stage's commit transaction, as batched inserts.
- **Failures.** A permanent sidecar refusal (4xx, e.g. an unreadable text layer) does not fail the document;
  the stage output then carries `textLayerError`, and the page text is extracted later on request (§8.4). A
  retryable error (5xx, timeout) retries the stage.
- **Determinism.** Blobs are content-addressed and rows are insert-if-absent (the page pointer is
  first-writer-wins). A re-run creates nothing and emits nothing; the integration test re-runs `normalize` on a
  finished job.
- **Stage output.** Adds `textPages` (pages with text) and, on a refusal, `textLayerError`.

#### Event `document.text_extracted` (v1, `aggregateType: document_version`)

```ts
payload: { versionId: uuid, source: 'text_layer' | 'ocr', pageCount: int, pageNos: int[] /* pages with text */ }
```

- It is emitted once per run that recorded new text renditions. That run is `normalize`, or a lazy extraction
  (§8.4), in which case `pageNos` covers that one page.
- The envelope has `documentId` and actor `{type: 'system', onBehalfOf: <submitter or reader>}`.
- The consumer is search (Phase 5): it rebuilds `search_page` from `page.text_blob_sha256`.

### 8.3 Lazy renditions, single-flight (T3.22)

`RenditionService.getOrCreate(tx, tenantId, identity, find, produce, {leaseMs?, waitMs?})`:

1. If `find()` returns the rendition, it is returned.
2. Within one process, concurrent callers share one promise.
3. Across processes, the first caller inserts a `rendition_claim` row and commits; then it calls the sidecar
   (outside any transaction), records the rendition, and deletes the claim.
4. The other callers poll `find()` with a backoff of 25 → 250 ms. While they wait:
   - a claim whose lease has expired (its holder crashed) is taken over;
   - a released claim with no rendition (its holder failed) is claimed again.
5. After `waitMs` (default lease + 5 s) the caller gets **503 `SERVICE_UNAVAILABLE`** and can retry. The
   lease is `IMAGING_TIMEOUT_MS + 5 s`.

Some notes on how it is used:
- `getOrCreatePage` (page images) and `TextLayerService.getOrCreatePage` (page text) both use it.
- `normalize` renders `view` and `thumb` eagerly for **pages 1–3** only (`EAGER_PAGES = 3`, down from 50). Every
  other page and preset (`zoom`, thumbnails past page 3) is rendered on first request.
- The integration tests cover: 8 parallel HTTP requests give 1 render; two `RenditionService` instances (two
  replicas) give 1 render; a stale claim is taken over; a live claim makes callers wait for its result, then
  503.

### 8.4 HTTP API (T3.23, under `/api/v1`)

Every route loads the document through CORE's `DocumentAccessService` (`PipeAccessPort.loadVersion`). That
gives 404 without READ_META, or for another tenant's id, and 403 without the right below. `version` defaults
to the current version.

| Method + path | Right | Success | Errors / notes |
|---|---|---|---|
| `GET /documents/{id}/pages/{n}/text?version=` | READ_CONTENT | 200 `PageText` (below), `Cache-Control: private, max-age=300` | 404 past the last page or unknown version, 400 for `n < 1`, 503 while there are no pages yet. Versions made before Phase 3 are extracted on first request (single-flight). Audited as a view `{page, content: 'text'}` |
| `GET /documents/{id}/content?disposition=inline&version=` | READ_CONTENT | **200** whole file or **206** one range, streamed through the API | 416 for a range past the end. Audited as a view `{disposition: 'inline', content: 'original'}` (CORE dedupes views, so the many range requests of one reading count once) |
| `GET /documents/{id}/content?disposition=attachment&version=` (the default) | DOWNLOAD | **302** to a 60 s presigned URL (unchanged) | Audited `document.downloaded` `{disposition: 'attachment', content: 'original'}`; this is the Activity "downloaded" row of demo step 4 |
| `GET /documents/{id}/renditions/normalized_pdf?version=` | READ_CONTENT | 200/206/416 as for inline, `application/pdf` | For an image, the converted PDF; for a PDF, the original (a PDF is its own normalized form in v1). 404 when there is none. Any other `{kind}` → 400. Audited as a view `{content: 'normalized_pdf'}` |
| `GET /documents/{id}/renditions?version=` | READ_CONTENT | 200 `{items:[{id,versionNo,kind,pageNo,contentType,size,createdAt}]}` | Now also lists `ocr_text` / `ocr_words` per page, and only pages 1–3 of `page_image`/`thumbnail` until others are requested |

#### `PageText` (JSON)

```jsonc
{
  "pageNo": 1,
  "text": "Annual report 2026\nRevenue grew by 12% compared with 2025.",
  "words": [ { "t": "Annual", "x": 0.12101, "y": 0.06786, "w": 0.10274, "h": 0.02873 } ],
  "confidence": null,          // mean OCR confidence (Phase 8); null for the text layer
  "source": "text_layer",      // "ocr" from Phase 8
  "truncated": false           // the page hit the caps (10 000 words / 100 000 characters)
}
```

- **Coordinates.** `x`, `y` is the top-left corner of the word and `w`, `h` its size, as fractions of the
  **displayed** page. The origin is top-left and `/Rotate` and the crop box are applied. This is the frame of
  the page images and of a pdf.js viewport at rotation 0 (`page.getViewport({scale})`), so
  `left = x * viewport.width` and `top = y * viewport.height`. `c` (0..1) appears only for OCR words.
- **Text ↔ words.** Word *i* starts right after the *i*-th separator (`" "` or `"\n"`) of `text`. So a match
  at `[start, end)` in `text` covers the words whose ranges overlap it. Build the offsets once:
  `let o = 0; offsets = words.map(w => { const s = o; o += w.t.length + 1; return s; })`.
- A page without text answers `text: ""`, `words: []`.

#### Ranged streaming (pdf.js)

- **Response headers.**
  - Always: `Accept-Ranges: bytes`, `ETag: "<sha256>"` (strong), `Content-Length`, `Content-Type` (the
    original's MIME type, `application/pdf` for `normalized_pdf`), `Content-Disposition: inline; filename=…`,
    `Cache-Control: private, max-age=300, no-transform`, `X-Content-Type-Options: nosniff`.
  - On 206: `Content-Range: bytes start-end/size`.
  - `Access-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length, Content-Encoding, ETag,
    Content-Disposition`. The API is same-origin behind nginx today, so this only matters for a cross-origin
    deployment.
  - Never `Content-Encoding`.
- **Request headers.**
  - `Range: bytes=a-b`, `bytes=a-` and `bytes=-n` give 206. The end is clipped to the size.
  - A range starting at or past the end gives 416 with `Content-Range: bytes */size`.
  - Several ranges, or a malformed header, give 200 with the whole file.
  - `If-Range: "<etag>"` gives 206 when it matches and 200 with the whole file when it does not.
- **Aborts.** When the client aborts (pdf.js cancels its first whole-file request once it sees ranges work),
  the storage stream is destroyed.
- **Suggested pdf.js call.** Cookies are sent same-origin; with a bearer, pass
  `httpHeaders: {Authorization}`.

  ```ts
  pdfjs.getDocument({
    url: `/api/v1/documents/${id}/renditions/normalized_pdf?version=${n}`,   // or content?disposition=inline for PDFs
    withCredentials: true, rangeChunkSize: 65536, disableAutoFetch: true, disableStream: true,
  });
  ```

  `renditions/normalized_pdf` works for every PDF and image document. Use `content?disposition=inline` when
  you want the original bytes of a PDF.

### 8.5 Audit and errors

- There are no new audit actions. Reads use CORE's `document.viewed` (deduplicated) and `document.downloaded`,
  with the `details` listed above.
- There are no new error codes. 503 `SERVICE_UNAVAILABLE` is reused for "still processing" and for "a lazy
  rendition is still being produced".

### 8.6 Isolation (`pnpm test:isolation`)

- `tools/isolation/checks/pipe.mjs` adds `content?disposition=inline`, `renditions/normalized_pdf` and
  `pages/1/text` to the acme-ids-on-the-globex-host probes (each must answer 404/401). It also adds
  `document.text_extracted` to the "tenant_id on every PIPE outbox event" check.
- `tools/isolation/checks/api-operations.mjs` fills `{kind}` with `normalized_pdf`, so the automatic sweep over
  every OpenAPI operation probes the new route with a real acme id.
- Text blobs are `file_blob` rows under `tenants/<t>/`, so the existing key-prefix check covers them.
- `rendition_claim` is FORCED-RLS; the RLS coverage test passes. The in-process versions of these checks are in
  `apps/api/src/pipe.int.test.ts`.

### 8.7 Schema, contracts, exports

- **Migration** `0030_rendition_claim.sql` (PIPE numbers from 0030; CORE uses 0017–0029):
  `rendition_claim (tenant_id, id, version_id, kind, page_no default 0, params_hash, claimed_by, expires_at, created_at)`,
  with `unique (tenant_id, version_id, kind, page_no, params_hash)` and an FK to `document_version` (on delete
  cascade). `db.ts` is regenerated. A merge with CORE's migrations needs `pnpm db:types` again.
- **Contracts.**
  - Added: `TextLayerRequest`, `TextLayerWord`, `TextLayerPage`, `TextLayerResponse` (sidecar); `WordBox`
    (now an OpenAPI component), `PageText.truncated`, `GetPageTextQuery`, `StreamableRenditionKind`,
    `RenditionKindParams`, `GetRenditionQuery`; the event `DocumentTextExtracted`.
  - Removed: the api-client model `PageTextWordsItem`, replaced by `WordBox`.
- **`@dms/core` exports.** `TextLayerService`, `TEXT_LAYER_BATCH`, `wordsJson`, `StoredWords`,
  `TEXT_LAYER_PARAMS_HASH`, `pagePresetParamsHash`, `RenditionIdentity`, `parseRange`, `RangedContent`,
  `NormalizeStage`, `EAGER_PAGES`, `loadJob`. `ImagingPort` gains `textLayer()`, so test fakes must
  implement it.
- **`ContentService`.** Adds `setPageText`, `findPage`, `registerBlobs`, `addRenditions` (batched),
  `claimRendition` and `releaseRenditionClaim`.

### 8.8 Known gaps

- There is no backfill job for versions ingested before T3.21. Their text is extracted page by page on first
  `GET …/text`, which also emits `document.text_extracted` for that page. A one-shot backfill (enqueue
  `normalize`-text for every version without `ocr_words`) can come with search in Phase 5.
- There is no `/text-layer` for check-in renditions outside ingest. Check-in goes through the `new_version`
  profile, so `normalize` already extracts text.
- Multi-range requests (`bytes=0-1,5-6`) answer the whole file, not `multipart/byteranges`. pdf.js never sends
  them.
- `GET /documents/{id}/renditions/{kind}` serves only `normalized_pdf`. Other document-level kinds
  (`searchable_pdf`, `redacted_pdf`) will join the enum when they exist.
- Thumbnails past page 3 are rendered on first request. A thumbnail rail of a 120-page document triggers up to
  117 small renders as it scrolls. Each is single-flight and cached; the UI should load thumbnails lazily.

## 9. Web app (T3.40–T3.43)

The screens call the typed client in `@dms/api-client`. The shapes are the **generated** model (`Preferences`,
`PreferencesPatch`, `RecentDocument`, `RecentDocumentsPage`, `PageText`, `WordBox`, `RestoreVersionDto`,
`DocumentVersion.restoredFrom`); `packages/api-client/src/phase3/` keeps only thin wrappers that add what the
generated endpoints lack (an AbortSignal-first signature, the response ETag, one Idempotency-Key per dialog, defaults
for a cached preferences copy) and the UI names of the enums (`Density`, `ViewMode = 'pages' | 'text' | 'both'`).
The MSW mocks (`mocks/phase3.ts`, `mocks/pdf.ts`) follow the same contract, so the mock e2e suite and the real stack
exercise the same code paths.

### 9.1 Viewer (T3.40, T3.41)

- **pdf.js source.** `GET …/renditions/normalized_pdf?version=n` for PDFs **and images** (`image/*`: the PDF that
  `normalize` converted it to), with `rangeChunkSize` 64 KiB, `disableAutoFetch`, `disableStream`, same-origin
  cookies. The API streams 200/206 itself (no presigned redirect, no bucket CORS). On any failure (404 for a type
  without a normalized PDF, 503, a broken file) the page column falls back to the Phase 1 page images
  (`GET …/pages/{n}?size=view|zoom`). `data-render-mode` on the page column is `pdf` or `image`.
- **Virtualisation.** `@dms/viewer-core` lays out every page from its size (pdf.js viewport, else the default
  aspect) and only the visible pages ± 1 are in the DOM; canvases render at `zoom × devicePixelRatio`.
- **Thumbnail rail.** `GET …/pages/{n}?size=thumb`, `loading="lazy"`. Thumbnails past page 3 are rendered on first
  request by PIPE (single-flight), so scrolling the rail of a 120-page document triggers small lazy renders.
  Thumbnails are not views.
- **Word overlay and coordinates.** `PageText.words` are fractions of the page **as displayed** (crop box and
  `/Rotate` applied), the frame of `page.getViewport({scale})` at its default rotation. The overlay, the find
  highlights and the page canvas share one box of that size; the toolbar's rotate button is a CSS rotation of the
  whole stack, so no coordinate conversion is needed. Checked on `services/imaging/tests/corpus/rotated.pdf`
  (`/Rotate 90`): pdf.js puts the first glyph's baseline at x = 0.926, y = 0.043 of its 595 × 842 viewport, inside
  the sidecar's box for "Page" (x 0.918–0.963, y 0.043–0.109).
- **Text view and find.** One `GET …/pages/{n}/text` per page (TanStack Query, `staleTime: Infinity`: a version's
  text never changes). Find loads every page's text once there is a query (120 small GETs for the Annual report),
  matches in `text` and maps hits to words through the separator rule of §8.4. A page without text answers 200
  `text: ""`; a 404 (past the last page, unknown version) is also shown as an empty page. Each text read counts as a
  view (recent documents), deduplicated by CORE.
- **View mode.** `?view=pages|text|both` in the URL; the default is `preferences.viewer.defaultMode`.

### 9.2 Download and restore (T3.42)

- **Download ▾**: "Original" (the version on screen) and one item per version; the browser navigates a hidden
  `<a download>` to `content?disposition=attachment&version=n` (302 to a presigned URL). Audited
  `document.downloaded`, shown as "Downloaded" in Activity.
- **Restore as new version** (Versions tab, or the banner of an old version): shown with `editContent`, when the
  document is not checked out by someone else and not processing. `POST …/versions/{n}/restore` with `If-Match` (the
  document ETag) and one Idempotency-Key per dialog, no body (CORE's default comment "Restored from v{n}"). The
  Versions tab tags `source: 'restore'` rows "restored"; Activity labels `document.version_restored` "Version
  restored" (details `{from, comment}`).

### 9.3 Home S1 and Preferences U1 (T3.43)

- **Home**: "Recently viewed" = `GET /me/recent-documents?limit=10` (`lastViewedAt`), "Checked out by me" =
  `GET /documents?checkedOutBy=me&limit=50`. A view is a page image (not a thumbnail), an inline or
  `normalized_pdf` read, a page-text read or a download, so opening a document in pdf.js fills the list.
- **Preferences**: density (`density`), language (`language`, `null` = browser) and default document view
  (`viewer.defaultMode`) are editable; `PATCH /me/preferences` sends nested deep-partial patches
  (`{viewer: {defaultMode: 'both'}}`), optimistic with rollback. Density is applied through
  `<html data-density>` (rows 40/32 px, controls 36/28 px) without a reload; the last value is cached in
  `localStorage dms.preferences` to avoid a flash at start-up, and the server value wins once loaded. Theme,
  date format, thumbnails, zoom and browse settings are stored by CORE but have no UI yet.

### 9.4 Mocks and e2e

- Mock seed `phase3` (`localStorage dms.mock.sample = 'phase3'`): Phase 2 plus `/Finance/Annual report.pdf` (120
  pages, real PDF bytes with Range support and exact word boxes) and `/Finance/Invoices/INV-4471.pdf` v1 + v2.
  Knobs: `dms.mock.contentFails = '1'` (content and `normalized_pdf` answer 503 → page-image fallback),
  `dms.mock.stageMs`.
- `apps/web/e2e/phase3.spec.ts` (mock journey) and `apps/web/e2e/demo/phase3.demo.ts` (real stack, run by
  `pnpm demo:verify 3`) share the step helpers in `e2e/support/phase3.ts`.

## 10. Integration notes (`phase-3`)

- **Merge.** CORE, then PIPE, then UI. The only conflicts were generated files (`openapi.json`, the api-client model
  index); they were regenerated (`pnpm openapi:gen`, `pnpm --filter @dms/api-client api:gen`), and `pnpm db:types`
  matched the auto-merged `db.ts` (migrations 0017 CORE + 0030 PIPE).
- **Contract alignments in the web app** (the UI stream had worked from assumptions):
  - preferences: flat `{density, language, defaultView}` → CORE's nested shape (`viewer.defaultMode`, `'pages'`
    instead of `'page'`), deep-merged patches, `null` resets;
  - recent documents: `viewedAt` → `lastViewedAt` (+ `lastVersionNo`);
  - restore: Idempotency-Key optional, audit details `{from, comment}` (not `fromVersionNo`), `restoredFrom`;
  - page text: `truncated`; a page without text is 200 with `text: ""`, 404 only past the end;
  - word boxes: the displayed page with `/Rotate` applied, which is the frame the overlay already used (pdf.js
    viewport at its default rotation); comments corrected, verified on `rotated.pdf`;
  - pdf.js source: `renditions/normalized_pdf` instead of `content?disposition=inline`, so images use pdf.js too;
  - views: text reads and non-thumbnail page images are views (CORE + PIPE); thumbnails are not.
- **Fixes found on the stack.**
  - The imaging sidecar crashed its worker process when two pdfium calls ran at once in the threadpool (lazy
    thumbnails of the rail, T3.22): engine work is now serialized per process (`ENGINE_LOCK`, pytest
    `test_concurrent_renders_and_text_layers_are_safe`). The API still maps a refused connection to 500 (see
    gaps).
  - The thumbnail rail took the browser's 6 connections before pdf.js asked for the PDF (first page 2.0 s cold):
    it now loads once the PDF is open.
  - `apps/web/Dockerfile` copies `packages/viewer-core`.
  - CORE's recent-documents int test used `content?disposition=inline` → 302; since T3.23 the API streams it, so
    the test records a view with an unsatisfiable range (416).
- **Remaining gaps** (besides §7 and §8.8):
  - `ImagingError UNREACHABLE` on a lazy read is answered 500; 503 `SERVICE_UNAVAILABLE` would let the browser
    retry. With the engine lock it no longer happens on the demo.
  - Rail thumbnails past page 3 are rendered one at a time per sidecar worker: scrolling the rail of a long
    document fills in progressively.
  - The word overlay lays words out horizontally; on a `/Rotate`d page a vertical word's selection box is
    stretched into its (correct) tall box. Find highlights are exact.
  - Find loads every page's text (120 GETs for the Annual report); a batch endpoint would help larger documents.
