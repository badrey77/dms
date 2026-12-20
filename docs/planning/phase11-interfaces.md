# Phase 11 interfaces: redaction burn-in (CORE + PIPE stream)

Written by the backend stream for the UI stream. Sources of truth: `packages/contracts/src/content/redaction.ts`, `content-read.ts`,
`events/redaction.ts`, `packages/contracts/openapi.json` and the generated `@dms/api-client`. Migration `0032_redaction.sql`.

## 1. Apply (T11.01)

`POST /api/v1/documents/{id}/versions/{n}/redactions/apply` body `{reason}` (1..500 chars). Needs `redact` (403 otherwise, 404 across tenants / unknown version).

* Burns **every** redaction mark of the version that is `pending` (frozen snapshot of marks and boxes). None: `422 NO_PENDING_REDACTIONS`.
  A run is already open: `409 REDACTION_IN_PROGRESS`. More than 100 pages: `422 REDACTION_TOO_LARGE`.
* `202 RedactionAccepted {operationId, revision, status: 'requested', markCount}`. `operationId` is the run id.
* A later apply makes revision 2, 3, ...; it always burns **all** marks of the version from the original (marks applied in earlier revisions
  included), so a revision supersedes the previous one. Earlier revisions stay stored; the API serves the latest completed one.
* While a run is open its marks are frozen (PATCH/DELETE `409 INVALID_TRANSITION`); marks drawn after the request stay `pending` for the next revision.
  When the run completes the marks of the run become `applied` and immutable (DB trigger + `409 INVALID_TRANSITION`).
* `GET .../redactions` (READ_CONTENT) lists runs newest first: `RedactionRun {id, revision, status: requested|running|completed|failed, reason, markCount, requestedBy, requestedAt, startedAt, completedAt, error{code,message}|null}`.
  A failed run keeps its marks `pending`; the user can apply again (next revision). Failure is fail-closed: non-viewers keep getting `409 REDACTION_PENDING`
  until a first revision completes.
* Audited: `redaction.requested` (route), `redaction.applied`, `redaction.failed`, `redaction.original_denied` (resource type `redaction_run`).

## 2. Find text (find and redact)

`GET /api/v1/documents/{id}/versions/{n}/text/find?q=&page=` (READ_CONTENT) gives `TextMatchList {versionNo, query, matches[{page, text, boxes[{x,y,w,h}]}], truncated}`.
`q` 2..200 chars; match is case/accent/whitespace/punctuation tolerant on whole words (`123 45 6789` finds `123-45-6789`; `45-6789` does not). One box per
text line a match spans, in the same page-fraction frame as redaction marks: create marks with `POST /documents/{id}/annotations {type:'redaction', geometry:{page,x,y,w,h}, payload:{reasonCode}}`.
Callers without `viewUnredacted` search the redacted text (same view rules as the text route). Max 500 matches (`truncated`).

## 3. Serving rules (every content route)

Routes: `content`, `pages/{p}`, `thumbnail`, `pages/{p}/text`, `renditions/{kind}`, the download redirect. Query flags `original` and `redacted` (booleans) on all of them.

| Version state | Caller with `viewUnredacted` | Caller without |
|---|---|---|
| never redacted | original | original |
| run open, no revision completed | original | `409 REDACTION_PENDING` |
| a revision completed | original by default; `?redacted=true` the latest redacted copy | latest redacted copy |

* `?original=true` without `viewUnredacted`: `403 ACL_DENIED` (audited). Both flags: `400`. `?original=true` on a never redacted version is a plain read.
* `?redacted=true` on a never redacted version is a plain read of the original too (there is nothing to hide; the response is not gated). On a version with
  an open run and no completed revision it answers `409 REDACTION_PENDING`, also for viewers.
* The choice is made on the server for the version addressed (`?version=n`, default the current one), whatever flags the client sends: a caller without
  `viewUnredacted` gets the redacted copy of a redacted version, older versions included, and never the original. Redaction is per version: an older
  version that was never redacted is served as it is.
* `renditions/redacted_pdf` always the redacted PDF; `renditions/normalized_pdf` returns the redacted PDF to non-viewers.
* Redacted PDF is image-only grayscale (text layer dropped, boxes burned in black, no Info/XMP/annotations/attachments); filename `<name>-redacted.pdf`.
* Page images / thumbnails come from the redacted PDF; `size=zoom` renders lazily from it. OCR text/words of the redacted copy are the page text for non-viewers.
* Cache: all content responses `Vary: Authorization, Cookie`; versions with a redaction run get `Cache-Control: private, no-cache` (ETag = content hash,
  so original and redacted never share an entry); the page text route is `private, no-cache` too (was `max-age=300`).

## 4. Renditions list: which variants the caller may switch between

`GET .../renditions` now returns `{items, variants, redaction}`:
`variants: [{kind: 'original'|'redacted', revision|null, createdAt|null}]` (`original` only with `viewUnredacted`; `redacted` once a revision is complete, latest only) and
`redaction: {state: 'none'|'pending'|'applied', revision|null, canViewUnredacted, activeRun: {id, revision, status}|null}`.
New rendition kinds in `items`: `redacted_pdf`, `redacted_page_image` (revision in params). For a non-viewer `items` hide the original-derived kinds.

## 5. Search

Non-viewers search the redacted text only (content hits, snippets, highlights); while a run is open the content is not searchable for them at all.
Viewers (`viewUnredacted` on the document's ACL) still match the original. Name, tags and field values are not redacted.

## 6. Events and realtime

Domain events (aggregate `redaction_run`): `redaction.requested`, `redaction.started`, `redaction.applied`, `redaction.failed`; plus `rendition.created`
for the redacted PDF and page images. SSE `/api/v1/me/stream` carries `document.changed` with `type: 'redaction.requested|started|applied|failed'` for holders of `readMeta`
(SSE payload `{documentId, folderIds, type}`, the same shape as other `document.changed` messages; it carries no version or revision): refetch
`GET .../renditions` and `GET .../redactions` of the document.

## 7. Errors

`NO_PENDING_REDACTIONS` 422, `REDACTION_IN_PROGRESS` 409, `REDACTION_TOO_LARGE` 422, `REDACTION_PENDING` 409, `ACL_DENIED` 403 (`?original=true`), `INVALID_TRANSITION` 409 (applied or frozen mark).

## 8. Sidecar and worker

Sidecar `POST /redact` (rasterize at OCR dpi, burn, re-OCR the burned raster, image-only PDF, metadata stripped, max 100 pages, <= 5000 boxes, body limit 1 MiB).
Worker job `redaction.run` (retry 3, 30 s, per-tenant concurrency 2). Transient errors retry; a permanent error or the last attempt fails the run.

## 9. Known gaps

* Highlight/note annotation payload text, document name, tags and field values are not redacted (they are metadata, not content).
* Apply is limited to versions of at most 100 pages.
* Redaction applies to one version: a secret also present in another version stays readable there until that version is redacted too.
* Find text returns the matched words and their page, no surrounding snippet.
* The int tests use a fake sidecar that burns by text; the real burn-in is covered by the sidecar pytest and `pnpm demo:verify 11`.
