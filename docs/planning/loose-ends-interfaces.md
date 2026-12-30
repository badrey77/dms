# Loose ends: text re-extraction and Arabic search forms

Migration `0038_dms_fold_presentation_forms.sql`. Schemas: `packages/contracts/src/text-reextract.ts`.
Service: `packages/core/src/content/text-reextract.service.ts`.

## Endpoint
| Call | Answer |
|---|---|
| `POST /api/v1/admin/text/reextract` `{folderId?, documentId?}` | `202 {jobId}` |

Permission `admin.pipeline` (`403 PERMISSION_REQUIRED`). No body field: every document of the workspace. `folderId` includes subfolders.
`400` both ids; `404` unknown, foreign or trashed document or folder; `409 CONFLICT` when a run is already queued or running.

## Job `text.reextract`
Tenant queue, policy `exclusive`: one queued or running job for the whole-workspace and folder runs of a tenant, and one per document
for single-document runs (so the button on a document works while a long run is going). Fair share like OCR; `retryLimit` 2,
`expireInSeconds` 12 h. A retry starts over, which is harmless.

It walks the current versions in batches of 50. Text-layer pages are extracted again; pages that were OCR'd are OCR'd again with
the language recorded for them, from the cleaned PDF when it still exists. Each version with re-read pages emits
`document.text_extracted`, so the search projection is rebuilt (also when the text did not change).

## Audit
`text.reextract_requested` (the caller) and `text.reextracted` (system, with counts: `documents`, `pagesReplaced`, `pagesUnchanged`,
`pagesKept`, `skippedRedacted`, `failed`).

## Decisions
- **No format version bump.** The two rows of a page (`ocr_text`, `ocr_words`) keep their params hash and are replaced in one
  transaction. A bump would have needed fallbacks to the old hashes wherever text is read (and `OCR_FORMAT_VERSION` also names the
  redacted copies), and would do nothing on a second extractor fix. The old blobs become unreferenced and the blob GC removes them.
- `produced_by` and `created_at` are carried over, so the monthly OCR page count does not move. `produced_by_version` is new.
- A page that now reads empty but had text keeps its old text (`pagesKept`).
- Versions with any redaction run are skipped entirely; redacted copies are never touched.
- Records and documents under legal hold are **included**: only derived text changes, not content or metadata.
- Trashed, disposed, purged and still-processing documents are skipped. Only current versions; older versions keep their old text.
- Filing and classification are not run again.
- Pages whose text was never extracted are left: the first read extracts them with the current code.

## Arabic presentation forms (L2)
`foldSearchText` (TypeScript) and `dms_fold` (SQL) now map U+FB50-FDFF and U+FE70-FEFC to base letters, NFKC on those characters
only, so Latin results do not change. No index depends on `dms_fold` and the migration rewrites no rows.

**After upgrading an existing install**, sign in as an administrator of each workspace and either
- use Admin > Pipeline > "Re-extract all text" (also fixes the reading order of Arabic text and reindexes), or
- call `POST /api/v1/admin/search/reindex` (search only).

Attached-particle prefix matching (wa, fa, bi, li, ka, al) was not added: stripping them without a morphology would return false
matches.
