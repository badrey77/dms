# Phase 1 interfaces

CORE and PIPE document their endpoints, ports and events in their own sections of this file (merged at
integration). This branch adds only the UI stream's section.

## UI assumptions

The web app (T1.40–T1.47) was built against `packages/contracts/openapi.json` as of Phase 0, the PIPE DTOs in
`packages/contracts/src/{content,ingest}`, and MSW mocks (`packages/api-client/src/mocks/phase1.ts`, `world.ts`).
Where the contract did not say yet, the UI assumes what follows. Hand-written client wrappers are in
`packages/api-client/src/phase1/` (`types.ts`, `api.ts`); they go away as soon as the generated client covers the
same routes.

### Lists and concurrency (CORE)

- **Children rows (D-16)** carry `rights` and `rowVersion` on every row, and on documents `status`,
  `processingStage`, `failureReason`, `lock`, `legalHold`, `currentVersionNo`, `mime`, `pageCount` and
  `sizeBytes` (`FolderChildItem`). These names now match CORE's §2. All fields are optional in the UI: when one is
  missing, the UI shows no badge for it and does not crash. No `status` is read as active.
- **ETag = `W/"<rowVersion>"`** (`etagOf`). F2 rename sends `If-Match` built from the list row's `rowVersion`.
  Without one, the UI reads the ETag from `GET /folders/{id}` or `GET /documents/{id}` when the dialog opens.
  The viewer uses the `ETag` header of `GET /documents/{id}` (read by `getDocumentWithEtag`) for rename and
  check-in.
- **412 `VERSION_CONFLICT`** opens the alert dialog "This item changed, reload?". 428 is a programming error and
  is shown as a generic problem message.
- **`Document`** gains `rowVersion` and `failureReason` (`Phase1Document`). `failureReason` appears in the browse
  details panel.
- **Rights in the UI.** Rename is offered when the row's `rights` include `editMeta`, or when `rights` is
  absent. "New folder" and "Upload" are not gated on rights in Phase 1: the server's 403 `ACL_DENIED` shows up as
  an error message.

### Check-out / check-in (CORE)

- `POST /documents/{id}/checkout` returns 200 with the lock. When someone else holds it, it returns 409
  `DOCUMENT_LOCKED`; the UI shows an error toast and refetches the document, which then shows "Checked out by
  {name}".
- If another user holds the lock, the viewer disables Check out and hides Check in. The reason is visible and
  linked through `aria-describedby`. Rename stays available (D-22: metadata edits are not blocked by a lock).
- `DELETE /documents/{id}/checkout` returns 204. The UI never sends `force`: forced release is an admin action
  that comes later.
- `POST /documents/{id}/checkin` takes `Idempotency-Key` (one per dialog submission) and `If-Match`:
  - with `uploadId`, it returns 202 `{ingestJobId, location}`; the UI polls `GET /ingest/{jobId}` and shows
    "Processing new version…" until the job completes;
  - without `uploadId`, it returns 200 with the document, unlocked.

### Versions and activity (CORE)

- `GET /documents/{id}/versions` lists newest first. Viewing an older version uses `?v=<n>` in the UI URL and
  `?version=<n>` on page and content URLs.
- Activity items are `{action, actor, occurredAt, versionNo, details}`, newest first. The UI labels these actions:
  `document.created`, `document.viewed`, `document.checked_out`, `document.checked_in`,
  `document.checkout_cancelled`, `document.renamed`, `document.downloaded`, `document.lock_forced` and
  `document.version_processing_failed`. Any other action is shown with the last part of its name, made readable. The UI reads `details.comment` (check-in)
  and `details.to` (rename, the new name).

### Uploads, ingest, content (PIPE; DTOs from `packages/contracts/src/{ingest,content}`, not in `openapi.json` yet)

- `POST /uploads` (Idempotency-Key) returns a `single` or `multipart` target with presigned URLs. The browser
  `PUT`s the bytes directly to storage over XHR, which reports progress; that request carries no cookies and no
  CSRF header. For multipart, `POST /uploads/{id}/complete` takes `{parts: [{partNumber, etag}]}`, so **the
  bucket CORS must expose the `ETag` response header**.
- `POST /ingest {uploadId, targetFolderId}` (Idempotency-Key) returns the `IngestJob`. The UI polls
  `GET /ingest/{id}` every 1.5 s until `completed`/`failed`/`cancelled`. `errors[].code` is mapped to text:
  `MALWARE` → "Failed: malware detected", plus every other `IngestErrorCode` (`UNSUPPORTED_TYPE`,
  `FILE_TOO_LARGE`, `CORRUPT_FILE`, `STAGE_TIMEOUT`…). An unknown code falls back to the error's `message`.
- New rows are visible to their uploader while `captured`/`processing` (CORE §1). The folder list polls while any
  row is processing.
- `GET /documents/{id}/pages/{n}?size=thumb|view|zoom&version=` returns an image; any image type works because
  the UI uses `<img>`.
- `GET /documents/{id}/thumbnail` may return 404 until the document is active; the UI shows an icon instead.
- `GET /documents/{id}/content?version=&disposition=attachment` downloads the original.
- `/__mock-s3/{id}` exists only in the mocks (the presigned-URL stand-in).

### Not used yet

- The preferences endpoint: grid columns are kept in `localStorage` (`dms.browse.columns`).
- Text view and pdf.js: the viewer shows server-rendered page images only.
