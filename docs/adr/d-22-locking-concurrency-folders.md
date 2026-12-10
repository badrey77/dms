# D-22 Locking, concurrency, folders

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-22](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Use the `document_lock` table (CONC), not columns on `document`.
  - `row_version` drives the ETag (`W/"<n>"`). `If-Match` is required on PUT, PATCH, DELETE and check-in.
  - Lock expiry defaults to 7 days. Others may edit metadata during a checkout, guarded by the ETag (Q-05).
  - `DELETE /folders/{id}` trashes **empty folders only** in B1; recursive trash comes later.
  - A subtree move larger than 10k rows becomes an async operation.
