# D-38 Quotas, limits, metering and billing hooks

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-38](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Quotas.** `tenant_quota` defines per plan, with per-tenant overrides:
  - storage bytes, documents, users and OCR pages per month;
  - max file size (2 GB, Q-12) and files per batch (500, Q-12);
  - ingest concurrency and API rate.
- **Enforcement.**
  - Token-bucket rate limits per tenant and per principal.
  - Storage and file size are checked at `POST /uploads` and again in `scan`; over the limit returns 413/422 `QUOTA_EXCEEDED`.
  - OCR pages per month are checked in the `ocr` stage; over the limit, OCR is skipped and the job is flagged `ocr_quota`.
  - User count is checked at JIT provisioning; over the limit, login is refused with an explanation.
  - At 80%, `tenant.quota_warning` goes to the tenant admins.
- **Metering.** A daily platform job fills `tenant_usage_daily` (storage, documents, active users, OCR pages, ingest jobs, API calls) and emits `tenant.usage_reported` to a **signed outbound billing webhook**. No billing-provider integration in v1 (Q-34).
