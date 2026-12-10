# D-19 Annotation anchoring

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-19](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.** Annotations anchor on `(version_id, page_no)` with geometry `{page, x, y, w, h}` normalized to 0–1 in unrotated page space (the UI §3 convention), not on `page_id`. Annotations do not carry over between versions.
