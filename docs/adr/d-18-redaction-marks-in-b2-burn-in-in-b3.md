# D-18 Redaction: marks in B2 (Phase 6), burn-in in B3 (Phase 11)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-18](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Redaction marks are `annotation.type='redaction'`, stored and filtered separately (`?type=`). They need REDACT and arrive in B2 (create, edit, list; no apply).
  - Apply is `POST /documents/{id}/versions/{n}/redactions/apply`, which returns 202 with an operation and emits `redaction.requested`. PIPE's sidecar rasterizes, burns, drops the text layer, re-OCRs, and writes `redacted_pdf` / `redacted_page_image`, emitting `rendition.created`. CORE then locks the marks and emits `redaction.applied`. This lands in **B3**.
  - Until a redacted rendition exists, users without VIEW_UNREDACTED get `409 REDACTION_PENDING` for content of a version that has applied marks.
