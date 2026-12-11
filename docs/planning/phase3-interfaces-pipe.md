# Phase 3 interfaces: PIPE (T3.20–T3.23)

PIPE stream, Phase 3 "Better reading". This file describes what PIPE adds for CORE and UI: the sidecar text
layer, page text in `normalize`, lazy single-flight renditions, and the reading API that pdf.js and the text view
use. Zod is the source of truth (`packages/contracts/src/content/{content-read,imaging}.ts`,
`packages/contracts/src/events/pipeline.ts`); `openapi.json` and the api-client are regenerated from it.

Demo steps that depend on it (MASTER_PLAN Phase 3): 2 (120-page PDF, page 1 in < 1.5 s), 3 (selectable text,
find "revenue"), 4 (download, "downloaded" in Activity).

## 1. Sidecar `POST /text-layer` (T3.20)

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

## 2. Page text in `normalize` (T3.21)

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
  It is the one place search reads page text from (§3.3); read it through `ContentService`.
- **Flow.** `normalize` runs `inspect` → `to-pdf` (images) → render `view`+`thumb` for pages 1–3 → `/text-layer`
  in batches of 100 pages (PDF only; images get empty pages without a call) → blob writes (8 in parallel, an
  existing object is skipped). All rows go in the stage's commit transaction, as batched inserts.
- **Failures.** A permanent sidecar refusal (4xx, e.g. an unreadable text layer) does not fail the document;
  the stage output then carries `textLayerError`, and the page text is extracted later on request (§4). A
  retryable error (5xx, timeout) retries the stage.
- **Determinism.** Blobs are content-addressed and rows are insert-if-absent (the page pointer is
  first-writer-wins). A re-run creates nothing and emits nothing; the integration test re-runs `normalize` on a
  finished job.
- **Stage output.** Adds `textPages` (pages with text) and, on a refusal, `textLayerError`.

### Event `document.text_extracted` (v1, `aggregateType: document_version`)

```ts
payload: { versionId: uuid, source: 'text_layer' | 'ocr', pageCount: int, pageNos: int[] /* pages with text */ }
```

- It is emitted once per run that recorded new text renditions. That run is `normalize`, or a lazy extraction
  (§4), in which case `pageNos` covers that one page.
- The envelope has `documentId` and actor `{type: 'system', onBehalfOf: <submitter or reader>}`.
- The consumer is search (Phase 5): it rebuilds `search_page` from `page.text_blob_sha256`.

## 3. Lazy renditions, single-flight (T3.22)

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

## 4. HTTP API (T3.23, under `/api/v1`)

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

### `PageText` (JSON)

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

### Ranged streaming (pdf.js)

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

## 5. Audit and errors

- There are no new audit actions. Reads use CORE's `document.viewed` (deduplicated) and `document.downloaded`,
  with the `details` listed above.
- There are no new error codes. 503 `SERVICE_UNAVAILABLE` is reused for "still processing" and for "a lazy
  rendition is still being produced".

## 6. Isolation (`pnpm test:isolation`)

- `tools/isolation/checks/pipe.mjs` adds `content?disposition=inline`, `renditions/normalized_pdf` and
  `pages/1/text` to the acme-ids-on-the-globex-host probes (each must answer 404/401). It also adds
  `document.text_extracted` to the "tenant_id on every PIPE outbox event" check.
- `tools/isolation/checks/api-operations.mjs` fills `{kind}` with `normalized_pdf`, so the automatic sweep over
  every OpenAPI operation probes the new route with a real acme id.
- Text blobs are `file_blob` rows under `tenants/<t>/`, so the existing key-prefix check covers them.
- `rendition_claim` is FORCED-RLS; the RLS coverage test passes. The in-process versions of these checks are in
  `apps/api/src/pipe.int.test.ts`.

## 7. Schema, contracts, exports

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

## 8. Known gaps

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
