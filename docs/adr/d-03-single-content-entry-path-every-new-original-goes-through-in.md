# D-03 Single content entry path: every new original goes through `ingest_job`

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-03](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `POST /ingest` is the only way to create a document with content, from B1 on.
  - A **check-in** is a facade over ingest: `POST /documents/{id}/checkin {uploadId, comment}` creates an `ingest_job(source='checkin', target_document_id)` and returns `202 + Location: /api/v1/ingest/{jobId}`.
  - The user keeps the lock until the `register` stage creates version n+1. That stage releases the lock in the same transaction.
  - A check-in without a file (release the lock, nothing else) is synchronous and returns 200.
  - **Restore-as-new-version** reuses an existing blob, needs no scan, and stays synchronous in CORE.
  - `POST /documents` without content (placeholder or metadata-only) comes in B2.
  - CORE exposes the in-process `CoreIngestPort` (`registerFromIngest`, `fileFromIngest`), which is idempotent on `ingest_job.id`. PIPE calls it.
