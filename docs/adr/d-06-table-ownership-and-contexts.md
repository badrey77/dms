# D-06 Table ownership and contexts

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-06](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- See §3.3. The **Content** context (`volume`, `volume_placement_rule`, `file_blob`, `upload`, `page`, `rendition`) is owned by **PIPE**. CORE reads it only through `ContentService` and never writes it.
- **Capture/Processing** tables are PIPE's. **Repository, IAM, Audit, Metadata, Search, Annotation, Workflow, Records and Notifications** are CORE's.
- Ingest tables follow CONC naming: `ingest_job`, `ingest_item`, `ingest_stage_run` (PK job, stage, attempt), plus PIPE's `ingest_batch`.
- `ingest_job.status ∈ {queued, running, review, completed, failed, cancelled}`. A duplicate is `completed` with `result.duplicateOf` under the policies allow/link, or `failed` with code `DUPLICATE` under reject.
- **Read with:** CORE §6 risk 3 (resolved), CORE §3.5 (`version_file` dropped; `document_version.original_blob_sha256` per CONC); PIPE §2.1 (status enum, `ingest_job_stage` renamed); CONC §2.6.
