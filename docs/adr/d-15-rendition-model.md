# D-15 Rendition model

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-15](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `rendition (id, version_id, page_no null, kind, blob_sha256, params_hash, produced_by, produced_by_version, created_at)` with unique `(version_id, kind, coalesce(page_no,0), params_hash)`.
  - **A row exists only once its blob exists.** Pending work is a job, so there is no `status` column.
  - `kind ∈ {normalized_pdf, searchable_pdf, page_image, thumbnail, ocr_text, ocr_words, email_body_pdf, redacted_pdf, redacted_page_image, preview}`.
  - `page.image_blob_sha256` and `page.text_blob_sha256` remain as convenience pointers.
  - Missing page images are created on demand by `RenditionService.getOrCreate` (single-flight).
