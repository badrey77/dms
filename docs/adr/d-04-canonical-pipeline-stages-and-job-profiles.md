# D-04 Canonical pipeline stages and job profiles

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-04](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.** Stage names, in order:

  | # | Stage | Does | Phase |
  |---|---|---|---|
  | 1 | `scan` | Stream from staging, compute sha256, verify size, enforce limits, sniff MIME (magic bytes + allowlist), run the ClamAV AV scan, quarantine on hit, promote to CAS and write `file_blob`. Skipped if the blob is already `scan_status=clean` under the same signature DB version. | B1 |
  | 2 | `register` | Calls `CoreIngestPort.registerFromIngest`. It creates the document in status `captured` with v1, or adds version n+1 to the target document and releases its lock. Emits `document.captured` / `document.version_created`. | B1 |
  | 3 | `normalize` | Converts to PDF if needed (images in B1; Office/HTML/email through Gotenberg in B3). Counts pages, writes `page` rows, renders `page_image` (pages 1–3 eagerly, the rest lazily) and `thumbnail`, and extracts any embedded text layer to `ocr_text`/`ocr_words` renditions plus `page.text_blob_sha256`. The first post-register stage moves the document `captured → processing`. | B1 (PDF/TIFF/JPEG/PNG), B3 (Office/email) |
  | 4 | `cleanup` | Deskew, despeckle and blank detection. Output is a rendition; the original is never touched. | B3 |
  | 5 | `ocr` | ocrmypdf/Tesseract on cleaned pages: `searchable_pdf`, per-page text and words, confidence. Skipped when the text layer is good. | B3 |
  | 6 | `classify` | Rules: barcode, source mapping, keywords/regex, manifest. | B3 |
  | 7 | `extract` | Zones, regex, barcodes and manifest values, with confidence, page and bbox. | B3 |
  | 8 | `validate` | Types, required fields, normalization, lookups, duplicate check. Routes to `review`. | B3 |
  | 9 | `file` | Calls `CoreIngestPort.fileFromIngest`: writes template and field values, links attachments, and transitions to `filed`. | B1 |

  **Job profiles** (`ingest_job.profile`):
  - `minimal` (B1 default): scan, register, normalize, file.
  - `full` (B3 default for new documents): all nine stages.
  - `new_version` (check-in): scan, register, normalize, cleanup, ocr, file. In this profile `file` only marks the job complete and leaves document status alone.
  - `eform`: scan, register, normalize, extract (form values at confidence 1.0), validate, file.

  CONC's separate `thumbnail` stage is folded into `normalize`. The staging table `ingest_page` from PIPE is **dropped**: from `register` onward, stages write `page` and `rendition` directly against `version_id`.
