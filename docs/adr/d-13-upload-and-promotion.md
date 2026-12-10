# D-13 Upload and promotion

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-13](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `POST /uploads` returns presigned single PUT URLs (≤ 64 MB) or multipart part URLs, all into `dms-staging`.
  - `POST /uploads/{id}/complete` only checks the object size with HEAD and marks the upload `uploaded`.
  - **All hashing, sniffing, AV scanning and CAS promotion happen in the `scan` stage** in the worker, never in the API.
  - Small files (< 20 MB) may be posted as multipart directly to `POST /ingest`. The API writes them to staging and creates the upload row.
  - Pollers (watched folder, email) create upload rows the same way.

- **Revised 2026-12-10 by D-36/D-38:** staging keys are tenant-prefixed; file-size and storage quotas are checked at `POST /uploads` and in `scan`.
