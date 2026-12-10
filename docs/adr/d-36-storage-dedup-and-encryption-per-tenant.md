# D-36 Storage, dedup and encryption per tenant (revises D-13, D-14, D-29)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-36](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Blobs and dedup.**
  - `file_blob` PK is `(tenant_id, sha256)`. **Dedup is per tenant**, so there is no cross-tenant existence oracle.
  - Object keys: `tenants/<tenant_id>/sha256/ab/cd/<hex>`. Staging, derived and quarantine use the same prefix scheme, for example `staging/tenants/<tenant_id>/<upload_id>`.
- **Volumes.**
  - `volume` becomes a platform table: buckets are infrastructure, managed in the platform console.
  - The tenant-owned `tenant_volume` maps roles (primary, derived, quarantine, archive) to volumes. This leaves room for a dedicated bucket per enterprise tenant later (Q-33).
- **Encryption: per-tenant KMS key** (recommended and adopted).
  - SSE-KMS with key `tenant-<id>`, created at provisioning: MinIO + KES in staging and production, and in the `kms` compose profile. Plain dev uses a single SSE-S3 key.
  - This gives key rotation per tenant and **crypto-shredding at offboarding** (D-39). Per-document keys are still out (D-29).
  - Postgres uses platform-level storage encryption.
- **Presigned URLs** are minted only after the ACL check, always under the tenant prefix. Bucket policy denies `ListBucket` to the app user (defense in depth).
- **Quota checks** for file size and storage run at `POST /uploads` and in `scan` (D-38).
