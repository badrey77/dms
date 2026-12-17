# Phase 8 interfaces: OCR and conversion

PIPE stream (T8.20 to T8.24 and the demo fixtures). The OpenAPI document (`packages/contracts/openapi.json`) and the generated
client are the source of truth for API shapes; the sidecar contract is the committed JSON Schemas in
`services/imaging/src/dms_imaging/schemas/` (`cleanup-*`, `ocr-*`) with the Zod side in `packages/contracts/src/content/imaging.ts`.

## 1. Imaging sidecar

| Endpoint | Request | Response |
|---|---|---|
| `POST /cleanup` | `{source, deskew=true, despeckle=true, rotate=false, output}` | `{key, sha256, bytes, pageCount, pages[{pageNo, deskewDeg, rotatedDeg, despeckled}], engine}`: one cleaned PDF on the derived volume, same page sizes as the source |
| `POST /ocr` | `{source, pages?, languages='auto', defaultLanguage='eng', autoRotate=true, searchablePdf=false, output?}` | `{format, pageCount, pages[OcrPage], searchablePdf: {key,sha256,bytes}\|null, engine}` |

`OcrPage = {pageNo, text, words[{t,x,y,w,h,c,d}], confidence|null, dir, language, script|null, rotation, lines, truncated}`.

* `x,y,w,h`: fractions of the displayed page of the source (same frame as the text layer and the page images).
* `c`: word confidence 0..1 (Tesseract `x_wconf / 100`); `confidence`: mean over the page's words.
* `d`: `rtl` or `ltr` per word, from its first strong character. `dir`: dominant direction of the page.
* **Logical order.** `words` and `text` are in reading order: lines top to bottom; inside a line, the first word of the
  sentence first, for Arabic too (a line made only of RTL words is ordered right to left by its boxes). `text` is the words joined
  with `" "` in a line and `"\n"` between lines, so `text.split(/\s+/)` equals `words[].t` (the i-th word starts after the i-th
  separator, as for the text layer). Bidi marks (U+200E/F, U+202A-E, U+2066-9, U+061C) are removed from words.
* **hOCR is the source of truth.** ocrmypdf's PDF text layer reverses word order of RTL lines; it is only produced on request
  (`searchablePdf`) and never read back.
* `languages`: a Tesseract spec (`eng`, `ara`, `ara+eng`, `fas+eng`, `urd+eng`) or `auto`. `auto` runs OSD per page: script
  `Arabic` gives `ara+eng`, other scripts or an undetectable page give `defaultLanguage`. `language` in the response is what was
  used. Unknown data gives `422 UNSUPPORTED_LANGUAGE`.
* `rotation`: degrees clockwise the scan was turned for recognition (OSD, confidence >= 2); boxes are already mapped back to
  the source frame.
* Installed data: `eng ara fas urd fra osd` (Debian packages = tessdata_fast; sizes and the `tessdata_best` swap are in the sidecar README).
* Calls take minutes on big scans: `IMAGING_OCR_TIMEOUT_MS` (client, default 330 s) vs `IMAGING_OCR_TIMEOUT_SECONDS` (sidecar, 300).
  The worker sends at most 10 pages per `/ocr` call and cleans at most 100 pages per `/cleanup` call.

## 2. Pipeline

### Profiles and stages
`PROFILE_STAGES` is unchanged (D-04). `full` is now accepted and is the **default for a new document** (`POST /ingest` without
`profile` and with `targetFolderId`); a check-in still defaults to `new_version`. Tests that need the old behaviour pass
`profile: 'minimal'`.

| Stage | Behaviour |
|---|---|
| `normalize` | unchanged for PDF/TIFF/JPEG/PNG. Office, HTML and `.eml` originals are converted by Gotenberg (section 3); the converted PDF is the `normalized_pdf` rendition and the source for page images and the text layer |
| `cleanup` | runs only when ALL pages need OCR (raster or image-only PDF, at most 100 pages). Output `{cleanedPdf: sha256, pages[{pageNo, deskewDeg}], engine}`; the blob is registered on the derived volume. Otherwise `skipped` with a `reason` |
| `ocr` | OCRs the pages that have no text (`page.text_blob_sha256` null and no OCR rendition yet). Input: the cleaned PDF of the last `done` cleanup run, else the original or converted PDF. Output `{pages, pagesWithText, confidence, languages, scripts, language:{language,source}, usedCleaned, engine}`; `skipped` (`reason: every page has text`) for PDFs with a text layer |
| `classify`, `extract`, `validate` | no handler until Phase 9: `skipped` (`reason: not configured yet`), the job still completes |
| `new_version` | runs the same `cleanup` and `ocr` |

Stage queues exist for all nine stages in the worker (`PIPELINE_STAGES`); `normalize`, `cleanup` and `ocr` are in the per-tenant fair share (`HEAVY_STAGES`).
Quota behaviour is unchanged (`scan` still enforces `assertStorageQuota`). OCR pages feed the usage meter: `ocrPagesThisMonth`
(`tenant_usage_daily.ocr_pages`, quota `ocrPagesPerMonth`) counts `ocr_words` renditions produced by `imaging/ocr` this month;
the quota is reported, not yet enforced.

### Where the OCR text lives (what the Text view and search read)
Per OCR'd page two renditions on the derived volume, like the text layer but with their own identity (`OCR_PARAMS_HASH`, `produced_by = 'imaging/ocr'`):
`ocr_text` (UTF-8, logical order) and `ocr_words` (JSON `{v, source:'ocr', confidence, truncated, dir, lang, words[{t,x,y,w,h,c,d}]}`),
and `page.text_blob_sha256` points at the `ocr_text` blob, the single place search reads page text from. A scan keeps its empty
text-layer rows from `normalize`; `TextLayerService.locate` prefers the OCR rows. `GET /documents/{id}/pages/{n}/text` answers
`source: 'ocr'`, `confidence` (mean), `words[].c`, and the additions `dir` (`rtl`/`ltr`), `language`, `words[].d`.
Re-running OCR writes nothing new (content-addressed blobs, insert-if-absent rows); a page OCR'd to nothing keeps an empty rendition and is not retried.

### OCR language (`ocrLanguage`)
Resolution, first match wins: the job option (`POST /ingest` JSON field or multipart field `ocrLanguage`, stored in
`ingest_job.options`, migration 0026) -> the target folder's setting -> the tenant default -> env `OCR_DEFAULT_LANGUAGE` (default
`auto`). Values: `auto` or a Tesseract spec (`^(auto|[a-z]{3}(\+[a-z]{3})*)$`). **CORE** supplies the two middle sources by
providing `OCR_SETTINGS_PORT` (`OcrSettingsPort { folderLanguage?(trx, folderId), tenantLanguage?(trx) }`, `@dms/core`); with no
provider only the job option and the env default apply. `OCR_FALLBACK_LANGUAGE` (default `eng`) is the sidecar's `defaultLanguage`.

### Events
| Event | Payload | When |
|---|---|---|
| `ingest.stage_changed` (new) | `{jobId, profile, stage, status: running\|done\|skipped\|failed, documentId}` | a stage run starts / ends (the final failed attempt only); drives "My imports" and the pipeline monitor |
| `document.text_extracted` | `{versionId, source: 'text_layer'\|'ocr', pageCount, pageNos}` | `ocr` emits it with `source: 'ocr'`; the search projection already reindexes on it |
| `ingest.completed` / `ingest.failed` / `rendition.created` | unchanged | |

## 3. Conversion (Gotenberg)

* Compose service `gotenberg` (profile `app`, image `gotenberg/gotenberg:8`, `127.0.0.1:3000`): Chromium without JavaScript and
  without network (`--chromium-deny-private-ips/public-ips`), LibreOffice for Office. Env `GOTENBERG_URL`, `GOTENBERG_TIMEOUT_MS`.
* Accepted by `scan` (magic bytes + a matching extension; a renamed file is refused `UNSUPPORTED_TYPE`):
  `.docx .xlsx .pptx` (ZIP with `[Content_Types].xml` and `word/`, `xl/` or `ppt/`), `.odt` (`mimetype` entry), `.html/.htm`
  (doctype or `<html`), `.eml` (RFC 5322 headers). Stored mimes: the OOXML/ODF types, `text/html`, `message/rfc822`.
* The original is kept as is and downloads with its own content type; `GET /documents/{id}/renditions/normalized_pdf` serves the
  PDF (the viewer reads that for non-PDF originals). Lazy page images and lazy page text of such documents are rendered from the
  `normalized_pdf` (`RenditionService.locateRenderable`).
* `.eml`: headers (From, To, Cc, Date, Subject), the HTML body (scripts, handlers, remote resources removed) or the plain text, and
  the attachment names, as one HTML page. Phase 10 replaces this with real attachment documents.
* Failures: Gotenberg 4xx (password protected, corrupt) -> `CONVERSION_FAILED`, permanent; 5xx/timeouts retry (`INTERNAL`).
  A retry from `normalize` reuses the PDF an earlier attempt converted. Originals above 100 MB are not converted (`FILE_TOO_LARGE`).

## 4. Admin routes (T8.23)

Permission `admin.pipeline` or `ingest.admin` (403 `PERMISSION_REQUIRED` otherwise); every route is scoped to the caller's tenant
(a job id of another tenant is 404). Audited.

| Route | Notes |
|---|---|
| `GET /admin/jobs?status&stage&submittedBy&code&limit&cursor` | `IngestJobPage`, newest first (index `ingest_job_created_idx`, `ingest_job_stage_idx`); `code` filters failed jobs by their last error code |
| `POST /admin/jobs/{id}/retry?fromStage=` | Idempotency-Key required; 202 `IngestJob`. Any **failed** job but MALWARE, also permanent codes; `fromStage` must be in the profile and not after the failed stage (400); resets the attempt counter; audit `ingest.retried` with `details.admin = true`. Earlier stage outputs are reused: retry from `ocr` runs only `ocr` (and what follows), not `normalize` |
| `POST /admin/jobs/{id}/cancel` | like `POST /ingest/{id}/cancel`; audit `ingest.cancelled` |
| `POST /admin/jobs/retry` `{ids[<=100], fromStage?}` | bulk: `{retried[], skipped[{id, reason}]}`; audit `ingest.bulk_retried` |
| `GET /admin/pipeline/stats` | `{byStatus{queued,running,review,completed,failed,cancelled}, byStage[{stage, queued, running, failed, avgSeconds24h}], failedByCode[{code, count}], completedLastHour, failedLast24h, oldestQueuedAt, ocrPagesThisMonth, generatedAt}` |

Unchanged and available to every user: `GET /ingest?submittedBy=me` is **My imports** (the list carries `stage`, `stages`,
`runs[{stage, attempt, status, startedAt, finishedAt, error}]`, `failure`, `retryable`, `cancellable`); there is no separate `/me/imports`.
`POST /ingest/{id}/retry` for the submitter still only accepts transient failures (`INTERNAL`, `STAGE_TIMEOUT`).
New `IngestErrorCode` values: `OCR_FAILED` (unknown language, unreadable page), `CONVERSION_FAILED`.

## 5. What CORE builds against

* **Arabic search normalization.** The text is indexed as extracted (`page.text_blob_sha256`). For Arabic to be findable, the
  search projection should normalise both the indexed text and the query: remove tashkeel (U+064B-0652) and tatweel (U+0640),
  fold alef forms (U+0622/0623/0625 -> U+0627), alef maqsura to ya (U+0649 -> U+064A), teh marbuta to heh (U+0629 -> U+0647, optional),
  map Arabic-Indic and Persian digits to ASCII, and keep NFC. Tesseract output is NFC and contains no bidi marks. Tokenisation
  on whitespace is enough (words are space separated); `simple` configuration, no stemming.
* **SSE.** Fan out `ingest.stage_changed` (plus `ingest.completed/failed`) as `ingest.updated` for the submitter and for
  `admin.pipeline` holders; the payload is thin, the client re-reads the job.
* **Settings.** Provide `OCR_SETTINGS_PORT` with the folder and tenant `ocrLanguage` settings (section 2); validate values against
  `OcrLanguage` from `@dms/contracts`.
* **Upload API.** `ocrLanguage` is accepted by `POST /ingest` (JSON and multipart); the upload drawer can pass it.
* **Demo orchestration (`demo:phase8`).** Build and start the stack with the new imaging image and Gotenberg; fixtures:
  `tools/demo/fixtures/scan-contract-300dpi.tif`, `scan-arabic-letter.tif`, `memo.docx` (committed, regenerate with
  `make_phase8_fixtures.py`), `big-1gb.pdf` (`pnpm demo:fixtures:phase8`, git-ignored, 1,000,000,000 bytes); `pnpm demo:break-sidecar`
  / `demo:fix-sidecar` toggle `/ocr` only (needs `IMAGING_ALLOW_FAULT_FLAG=1`, set in `infra/compose/pipe.yml`; the docker compose
  project of the demo must be the one in `infra/docker-compose.yml`, or set `DMS_IMAGING_CONTAINER`). After `break`, an upload fails at
  `ocr` after its retries (about 1 minute: `retryLimit 3`, back-off from 10 s); after `fix`, Admin > Pipeline > Retry from ocr completes it.

## 6. What the UI builds against

* **Upload drawer.** `POST /ingest` JSON with `uploadIds`, `targetFolderId`, optional `ocrLanguage` (`auto`, `eng`, `ara`, `ara+eng`).
  Accepted file types now include Office, HTML and `.eml`.
* **My imports.** `GET /ingest?submittedBy=me` + the `ingest.stage_changed` stream. Stage timeline = `job.stages` merged with `job.runs`
  (a stage with no run yet is pending). `skipped` stages (cleanup/ocr for PDFs with text, classify/extract/validate) render as skipped.
  A failed job shows `failure.code`/`message`; submitters can retry only when `retryable`.
* **Text view.** `PageText`: `source: 'ocr'`, `confidence` (page mean, 0..1), `words[].c` (per word, for low-confidence shading),
  `dir` and `words[].d`. For `dir: 'rtl'` render the page text with `dir="rtl"` and right-align; word boxes are in the page frame
  and need no mirroring. The text is in logical order: do not reverse it.
* **Admin > Pipeline.** `GET /admin/pipeline/stats` for the counters, `GET /admin/jobs?status=failed` (+ `stage`, `code`) for the failed list,
  `POST /admin/jobs/{id}/retry?fromStage=` (offer the stages up to the failed one), `POST /admin/jobs/retry` for the bulk action.
* **Viewer for Office/HTML/e-mail.** Load `/renditions/normalized_pdf`; the download button serves the original.

## 7. Known limits

* Tesseract's layout analysis (psm 3) can skip a short isolated line (seen on the last line of the Arabic fixture).
* A deskewed page keeps its canvas, so word boxes follow the straightened content: up to the skew angle (a few degrees) from the
  original raster; OSD rotation is mapped back exactly.
* Cleanup and OCR of one document are sequential and limited to 100 and unlimited pages respectively; page fan-out is T10.26.
* `searchablePdf` is not requested by the pipeline; the Arabic invisible text layer needs a font with Arabic glyphs (ocrmypdf warns without one).
* The OCR quota is metered, not enforced. Folder and tenant language settings depend on CORE.

---

# CORE stream (T8.01, T8.02, T8.90)

Migration `0027_arabic_search_ocr_settings.sql`: `dms_fold(text)`, `tenant.ocr_language`, `folder.ocr_language`, view `tenant_ocr_settings`.

## 8. Realtime: `GET /api/v1/me/stream` (SSE)

* Cookie session (through the BFF and the edge) or bearer. `Content-Type: text/event-stream`, `X-Accel-Buffering: no`,
  `Cache-Control: no-cache, no-transform`; the edge has an exact `location = /api/v1/me/stream` with `proxy_buffering off` and a 1 h read timeout.
  `retry: 3000`, then `ready` `{heartbeatSeconds: 25}`; a comment line `: ping` every 25 s.
* Every message has `id: <epoch>-<n>`. Missed events are **not replayed**: a request that carries `Last-Event-ID` first receives `resync`.
  The server closes each stream after 15 minutes (a changed role or session takes effect on reconnect); `EventSource` reconnects by itself.
* Messages (JSON in `data:`; ids only, the client re-reads):

| `event:` | `data` | Who gets it |
|---|---|---|
| `ingest.updated` | `{jobId, kind: 'stage_changed'\|'completed'\|'failed', stage: string\|null, status: string\|null, documentId: string\|null}` (`status` is the stage run status for `stage_changed`, else the kind) | the job's submitter; holders of `admin.pipeline` / `ingest.admin` |
| `document.changed` | `{documentId, folderIds: string[], type}` (`type` = the outbox event, e.g. `document.renamed`; `folderIds` = the document's folder and any from/to folder) | users with READ_META on the document's ACL |
| `folder.changed` | `{folderId, parentIds: string[], type}` | users with READ_META on the folder's ACL |
| `resync` | `{reason}` | everyone: refetch what is on screen (reconnect, too many changes, listener reconnect) |
| `ready` | `{heartbeatSeconds}` | on open |

* Flow: outbox event -> consumer `realtime` (worker, `RealtimeNotifier`, dedup in `processed_event`) -> `pg_notify('dms_realtime', {t: tenantId, k, ...ids})`
  (one channel, tenant id in the payload as for `acl_cache`) -> every API replica's `RealtimeHub` (LISTEN starts with the first stream) -> only the streams of
  tenant `t`, then the per-user rule above (readable ACL ids, 60 s cache). Several replicas are safe (each only serves its own connections).
  Notices are coalesced per resource for 150 ms; more than 500 pending per connection becomes `resync`.
* Subscribed events: `ingest.stage_changed|completed|failed`; the `document.*` lifecycle events (captured, filed, activated, renamed, moved, trashed, restored,
  version_created, locked, unlocked, metadata_updated, tags_changed, ...); `folder.created|renamed|moved|trashed|restored`.
* UI (T8.41): one `EventSource('/api/v1/me/stream')` per tab; on `ingest.updated` invalidate `['ingest', jobId]` and the My imports list; on `document.changed`
  invalidate the document and `folderIds` children lists; on `folder.changed` the folder and `parentIds`; on `resync` invalidate everything visible. Polling fallback when `EventSource` errors repeatedly.
* Isolation: `apps/api/src/phase8.int.test.ts` (real NOTIFY: submitter vs other user vs admin, other tenant, ACL filter) and `tools/isolation/checks/realtime.mjs`.

## 9. OCR language settings

* `ocrLanguage` (same pattern as the job option: `auto` or a Tesseract spec; `OCR_LANGUAGE_CHOICES` = `auto eng ara ara+eng fra fas urd` for the pickers):
  * workspace: `GET/PATCH /api/v1/tenant` (`admin.tenant`), `{ocrLanguage: string|null}` (null clears); audited `tenant.updated`.
  * folder: `PATCH /api/v1/folders/{id}` (EDIT_META, If-Match) now takes `{name?, ocrLanguage?: string|null}` (at least one; 400 otherwise); `Folder.ocrLanguage` is the folder's **own** value (null/absent: inherited). Audit `folder.ocr_language_changed`; no outbox event for a language-only change.
* `OCR_SETTINGS_PORT` is provided by `CoreOcrSettings` (`PipeModule`): folder = nearest ancestor (path `@>`) with a setting, tenant = `tenant_ocr_settings` view. Order stays: job option, folder, tenant, `OCR_DEFAULT_LANGUAGE`.
* UI: the upload drawer picker sends `ocrLanguage` on `POST /ingest`; folder settings and workspace settings PATCH as above.

## 10. Arabic search normalization

* SQL `dms_fold(text)` (immutable): NFC; remove U+064B-U+065F, U+0670, U+0640; U+0622/0623/0625/0671 -> U+0627; U+0649 -> U+064A; U+0629 -> U+0647; U+0660-0669 and U+06F0-06F9 -> ASCII digits.
  Used around every `to_tsvector` input (name, tags, fields, page text) and every `to_tsquery`/`plainto_tsquery`/`phraseto_tsquery` input in `PgSearchProvider`; the TS mirror is `foldSearchText` (`@dms/domain/search-query`), also used for query lexemes and the Arabic suggest prefix.
* Stored `search_page.text` and `search_document.name` stay original. `ts_headline` runs on the folded text; `remapHighlight` puts the marks back on the original text when the two differ, so snippets show the document's own characters (diacritics, original alef forms).
* Migration 0027 re-vectors existing Arabic pages/documents (adds folded lexemes); `POST /admin/search/reindex` rebuilds cleanly.
* Plan: the GIN indexes behave as before (under forced RLS the planner filters, see 0020); `dms_fold(<constant>)` is folded at plan time (EXPLAIN test in `pg-search-provider.int.test.ts`).
* UI: render snippets with `dir="auto"` (the `<mark>` markup is unchanged); Latin behaviour is unchanged.

## 11. Demo

`pnpm demo:phase8` (runs phase 7, checks imaging and Gotenberg, generates `big-1gb.pdf`; `--skip-big`), `pnpm demo:verify 8` (`phase8-probe.mjs`: stream, English and Arabic scans, memo.docx, settings, break/fix + retry from `ocr`), `docs/demo/phase-8.md`.
Not run by CORE (the demo stack belongs to the user): `phase8.mjs`, `phase8-probe.mjs`, `realtime.mjs` are syntax-checked only.

---

# UI stream (T8.40 to T8.44)

## 12. Routes and screens

| Screen | Route / entry | Notes |
|---|---|---|
| Upload drawer (S12) | Browse **Upload**, or drop files (or a folder) on the Browse area | `UploadDialog` rendered as a side drawer (`Dialog placement="end"`). Destination = current folder, changeable in a keyboard tree (`FolderPicker`); OCR language select (default **Inherited**: no `ocrLanguage` sent) |
| My imports (S13) | `/uploads` (nav label "My imports") | `GET /ingest?submittedBy=me`; every row has a stage list (`StageTimeline`) built from `job.stages` + `job.runs` (+ `failure.stage` when the job has no run row) |
| Admin > Pipeline (A5) | `/admin/pipeline` (`admin.pipeline`) | stats, per-stage table, failed jobs (filters status/stage/code), **Retry from <stage>** menu, cancel, bulk **Retry N selected** |
| Folder OCR language | Browse > More actions > "Folder OCR language..." | `PATCH /folders/{id}` `{ocrLanguage}` with If-Match; "Inherited" sends `null` |
| Workspace OCR language | Admin > Branding > "OCR language" | `PATCH /tenant` `{ocrLanguage}`; "Automatic (server default)" sends `null` |
| Realtime | every signed-in page (`RealtimeSync` in `AppShell`) | one `EventSource('/api/v1/me/stream')` per tab, `apps/web/src/lib/realtime.ts` |

## 13. How the pieces work

* **Uppy.** `@uppy/core` + `@uppy/aws-s3` **v4** (the callback API: `getUploadParameters`, `createMultipartUpload`, `signPart`, `completeMultipartUpload`).
  v6 of the plugin only speaks the S3 protocol (`signRequest`), which does not match this API's "all part URLs up front" contract. Single PUT up to
  64 MiB, multipart above it with 16 MiB parts (`PART_SIZE` must equal `target.partSize`, else the upload is refused client-side). Retries with delays
  `0, 1, 3, 5, 10, 30 s`; `offline`/`online` window events pause and resume all transfers. After `complete`, one `POST /ingest` per file (own Idempotency-Key).
* **Folder upload.** The folder button (`<input webkitdirectory>`) and a dropped folder (`webkitGetAsEntry` walk) keep relative paths. The API has no
  "upload a tree" call, so the client creates the missing subfolders under the destination with `GET /folders/{id}/children` + `POST /folders` (a 409
  re-lists) before `POST /ingest` for each file.
* **Realtime mapping.** `ingest.updated` -> `['/api/v1/ingest', jobId]`, My imports list, `/admin/jobs`, pipeline stats, and the document when `documentId`
  is set; `document.changed` -> the document and each `folderIds` children list; `folder.changed` -> the folder and `parentIds`; `resync` -> every active query.
  After 3 errors in a row without an `open`, the stream is closed and the active queries are invalidated every 15 s; the stream is retried after 60 s. The
  existing 1.5 s job polling is kept (it stops when a job is final), so the screens work without the stream too.
* **Text view.** For `source: 'ocr'` the page body gets `dir` from `PageText.dir`, lines `dir="auto"`, a header "Text read by OCR (<language>), confidence N%", and
  words with `c < 0.6` are underlined (dotted) with a title. Text is never reversed. `@dms/viewer-core` `linesOf` now takes `Word.d`: two `rtl` words are on
  one line while the next one starts to the left (a new line when it starts to the right); between words of different direction only the vertical band decides.
  `foldForSearch` (find in document) folds alef forms, alef maqsura and teh marbuta like `dms_fold` (diacritics are not removed there).
* **Bidi isolation.** `<bdi dir="auto">` on search snippets, result titles, field values and tags, file names (grid, My imports, Pipeline, Home, Trash),
  annotation notes, page titles; `dir="auto"` on `TextField`/`TextAreaField` inputs (`@dms/ui`).
* **Viewer.** Word/Excel/PowerPoint/ODT/HTML/eml (`isConvertedType`) load `renditions/normalized_pdf` through pdf.js like PDFs; Download > Original serves the original.

## 14. Mismatches and gaps found

* `POST /admin/jobs/{id}/retry` requires an `Idempotency-Key` (section 4). The OpenAPI document declares the header, but Orval's fetch functions never take header parameters (same for `retryIngestJob`), so `retryAdminJobFromStage` adds it through the request options.
* `@dms/api-client` re-exports the generated admin job routes selectively (`phase8/api.ts`); the generated `ingest` module is not exported (the hand-written Phase 1/2 wrappers cover it).
* `OCR_LANGUAGE_CHOICES` is duplicated in `@dms/api-client` (the web app does not depend on `@dms/contracts`); keep it equal to `packages/contracts/src/ingest/ingest.ts` (checked by `packages/api-client/src/phase8.test.ts`).
* Folders show only their own `ocrLanguage` (no inherited value is returned), so the folder dialog says "Inherited" when none is set; the workspace default is only readable by `admin.tenant`.
* A submitter's **Retry** in My imports is the existing `POST /ingest/{id}/retry` (transient failures only); "Retry from <stage>" is admin-only (Pipeline). `IngestJob` carries the submitter as an id only, so Pipeline shows no submitter name.
* A page reload loses an in-flight upload (no Golden Retriever persistence): resume covers network drops, not reloads. The API has no list-parts route: the uploader remembers the parts sent (`s3-multipart:part-uploaded`) and answers `listParts` with them on resume. Demo step 5 runs in the real-stack browser script with Playwright offline mode.
* Folder upload is mock-only; the browser test of the drawer in mock mode drives a directory input with Playwright.
* The mock build (`VITE_MOCK=1`) simulates the `full` profile for names containing `ocr`, `arabic`, `.docx`, `.eml` (`ocrfail`/`convfail` fail at ocr/normalize); seed `dms.mock.sample=phase8`.

## 15. Tests

`apps/web/src/lib/realtime.test.ts` (2), `apps/web/src/features/phase8.test.tsx` (4), `packages/viewer-core` Arabic lines/folding (2),
`apps/web/e2e/phase8.spec.ts` (5, mock, axe on each new route, dialog and menu), `apps/web/e2e/demo/phase8.demo.ts` (real stack, steps 1, 2, 3, 4, 6, 7).
