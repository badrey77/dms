# Phase 3 interfaces assumed by the UI (T3.40–T3.43)

Status: **ASSUMED** by the UI stream, written before the CORE (T3.01–T3.03) and PIPE (T3.2x text layer) contracts
were merged. The hand-typed client is `packages/api-client/src/phase3/` and the MSW mocks are
`packages/api-client/src/mocks/phase3.ts` and `mocks/pdf.ts`. Where CORE or PIPE settle on a different shape, change
the client and mocks there: the screens only use the typed functions.

General rules are unchanged from Phase 2: problem+json errors with a stable `code`, the ETag is `W/"<rowVersion>"`,
a missing `If-Match` gets 428, a stale one gets 412, mutations need `X-CSRF-Token`, and a replayed
`Idempotency-Key` returns the first response.

## 1. Content: pdf.js loading and downloads (T3.40, T3.42)

`GET /api/v1/documents/{id}/content?version=<n>&disposition=inline|attachment` (already in the contract).

- **inline**: pdf.js fetches it with `Range: bytes=a-b` (`rangeChunkSize` 64 KiB, `disableAutoFetch`,
  `disableStream`).
  - Assumed: the response is either the bytes directly (`206` with `Accept-Ranges: bytes`, `Content-Range` and
    `Content-Length`) or a `302` to a presigned storage URL that honours `Range`.
  - In the 302 case, storage must send CORS headers to the tenant origin, including
    `Access-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length`. Without them pdf.js falls back
    to downloading the whole file, which works but is slow on 120 pages.
  - If the request fails (any error), the viewer falls back to the Phase 1 page images
    (`GET …/pages/{n}?size=view|zoom`). It does the same for documents whose `mime` is not `application/pdf`.
- **attachment**: the browser navigates a hidden `<a download>`. The server is assumed to send
  `Content-Disposition: attachment; filename="…"` and to audit **`document.downloaded`**, which the Activity tab
  shows as "Downloaded".
- **View audit.** The UI still loads **page images for the thumbnail rail** (`GET …/pages/{n}?size=thumb`). The
  assumption is that the backend keeps recording `document.viewed` (deduped per user and version, D-11) on the
  page-1 image request, as in Phase 1, and that an `inline` content request may also count as a view. "Recently
  viewed" (§3) depends on this.

## 2. Page text (T3.41)

`GET /api/v1/documents/{id}/pages/{n}/text?version=<n>` returns `PageText` (already in the contract):
`{ pageNo, text, words: [{ t, x, y, w, h, c? }], confidence: number|null, source: 'text_layer'|'ocr' }`.

- Word boxes are **normalised 0–1 in the unrotated page space** of that version, top-left origin.
- `text` is the page's reading-order text. Each word is assumed to appear in `text`, in order and separated by
  whitespace; the UI maps hits back to words by walking `text`.
- **404 means "this page has no text yet"** (or never will, for images without OCR). The UI shows it as an empty
  page and does not treat it as an error.
- Find in document loads the text of every page (TanStack Query, cached per document, version and page). On 120
  pages that is 120 small GETs. A future `GET …/text?pages=a-b` batch endpoint would be welcome, but it is not
  required.
- When `source` is `ocr` and `confidence < 0.6`, a "Low OCR confidence" notice is shown above that page in the Text view.

## 3. Home S1 (T3.02, T3.43)

- `GET /api/v1/me/recent-documents?limit=10[&cursor=]` returns `{ items: RecentDocument[], nextCursor }`.
  - `RecentDocument` has the same fields as a `DocumentListItem` row: `id, name, folderId, folderPath, status,
    mime, pageCount, currentVersionNo, lock, rights`. It adds **`viewedAt`** (ISO timestamp, the last time the
    caller viewed it). Items are newest first, one per document.
  - Only documents the caller can still READ are returned. Trashed documents are excluded.
- `GET /api/v1/documents?checkedOutBy=me&limit=50` returns `DocumentListPage` (`items` with `folderPath` and
  `lock`). The documents are those whose lock holder is the caller.

## 4. Preferences U1 (T3.03, T3.43)

- `GET /api/v1/me/preferences` returns `{ density: 'comfortable'|'compact', language: 'en'|'fr'|null,
  defaultView: 'page'|'text'|'both' }`.
  - Missing keys take the defaults (`comfortable`, `null` meaning "use the browser language", `page`).
  - The same object is assumed to be embedded in `GET /me` as `preferences`.
- `PATCH /api/v1/me/preferences` takes a **merge patch** of any subset of the keys and returns the full object.
  - An unknown value returns 400 `VALIDATION_FAILED`.
  - No ETag or If-Match: last write wins, since the data is per user.
- Theme is deliberately absent: ui.md keeps dark mode out of phases 1–5.
- The UI applies density through `<html data-density>`, with rows of 40 or 32 px and controls of 36 or 28 px. It
  keeps a local copy (`localStorage dms.preferences`) to avoid a flash at start-up, and the server value wins once
  loaded.

## 5. Restore as new version (T3.01, T3.42)

`POST /api/v1/documents/{id}/versions/{n}/restore`

- **Headers:** `Idempotency-Key` (required, one per dialog), `If-Match` (the document ETag) and `X-CSRF-Token`.
- **Body:** optional `{ comment?: string }`. The UI sends none, and the server is assumed to default the comment to
  "Restored from v{n}".
- **201** returns the updated `Document`, with the `ETag` header. `currentVersion` is a new version `n_max + 1` that
  reuses v{n}'s blob (no copy) and its derived pages and text. Its fields are `source: 'restore'` and
  `comment: 'Restored from v{n}'`.
- **Errors:**
  - 400 `IDEMPOTENCY_KEY_REQUIRED`;
  - 403 (no `editContent`);
  - 404 (unknown version, or no READ_META);
  - 409 `DOCUMENT_LOCKED` (checked out by someone else; restoring is allowed when the lock is the caller's own);
  - 428 or 412 for If-Match.
- **Audit and activity:** `document.version_restored` with `details.fromVersionNo`, labelled "Version restored".
- **UI rule:** the button is shown only with the `editContent` right, when the document is not locked by someone
  else, and when it is not processing.
- `DocumentVersion.source` gains the value `'restore'` (it was `upload | checkin`). The Versions tab tags those
  versions "restored".

## 6. Mock seed `phase3` (`localStorage dms.mock.sample = 'phase3'`)

The seed is Phase 2 plus the following:

- `/Finance/Annual report.pdf`: 120 pages, A4, a real PDF with Courier text. "revenue" appears on page 1 and on
  every page where n % 3 == 1.
- `/Finance/Invoices/INV-4471.pdf`: v1 and v2 (comment "Corrected VAT"). The amounts and the footer
  "content revision r" differ between v1 and v2, so a restore can be checked from the text.

The mocks serve real PDF bytes with `Range`/206 support and exact word boxes. There are two mock knobs:

- `dms.mock.contentFails = '1'` makes `…/content` answer 503, which tests the page-image fallback.
- `dms.mock.stageMs` as before.

## 7. Real-stack demo (`e2e/demo/phase3.demo.ts`)

- Seed expected from CORE (T3.90): an "Annual report" PDF of at least 100 pages whose text contains "revenue",
  visible to alice; and INV-4471 with v1 and v2.
- The documents are found by walking `/folders/root` → `/folders/{id}/children`. `DMS_DEMO_REPORT_DOC` and
  `DMS_DEMO_INVOICE_DOC` override the names.
- Step 5 compares `GET …/pages/1/text?version=1` with the restored version's text, so it needs the PIPE text layer
  for the restored version (the same blob, so the same text).
- The script puts alice's checkout and density back at the end. Each run adds one restored version.
