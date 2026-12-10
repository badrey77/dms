# D-27 Phase scope adjustments

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-27](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **B1 adds:**
  - A **basic upload dialog** (multi-file into the current folder, presigned/multipart, job progress by polling). The full Uppy drawer with resume and CSV manifest stays in B3.
  - `GET /documents/{id}/activity` (filtered audit for anyone with READ_META), so the Activity tab works without `audit.read`.
  - `GET /me/recent-documents`.
  - `GET/PATCH /me/preferences`.
  - Text view for born-digital documents (text layer, D-04).
- **Moves to B2:** tags (UI planned them for B1).
- **B1 is read-only for volumes:** `GET /volumes` only; CRUD and placement rules come in B3.
- **OpenSearch** is not a phase; it is an adapter that ships when Q-14 volumes or relevance demand it (compose profile from B2).
- **Email import** is B3b, after the core B3 pipeline.
- **Read with:** UI §5 Phases 1 and 3, §2.2 S7; CORE §2 Phase 2 2.4; PIPE §4 1.5.
