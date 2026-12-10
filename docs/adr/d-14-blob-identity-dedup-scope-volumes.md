# D-14 Blob identity, dedup scope, volumes

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-14](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `file_blob (tenant_id, sha256)` is the PK. The storage key is `<volume prefix>/tenants/<tenant_id>/sha256/ab/cd/<hex>` (**revised by D-36**).
  - Dedup is **per tenant** (**revised by D-36**; it was per deployment under the reversed D-23). Volumes are platform-level, mapped to tenants by `tenant_volume`. A blob lives on the volume chosen when it was first written; the volume migration job moves it later.
  - v1 volumes are **`s3` only**. PIPE's `fs` volume is deferred until on-prem demands it (Q-15).
  - Volume `role ∈ {primary, staging, derived, quarantine, archive}`. Renditions go to `derived`.
  - Disposition **never deletes blobs**. Mark-and-sweep GC deletes after zero references plus a 7-day grace period, and never for held documents.
