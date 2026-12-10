# D-28 Caching and realtime

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-28](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - The principal-set and `readable_acl_ids` caches (TTL 60 s) are invalidated with `NOTIFY acl_cache` when `acl.changed`, `acl.reassigned` or `membership.changed` happen.
  - SSE is `GET /api/v1/me/stream`, cookie-authenticated, fed by a `realtime` outbox consumer through `NOTIFY`. Event names: `ingest.updated`, `task.assigned`, `review.count`, `document.updated`, `notification`. It arrives in B3; earlier the client polls.

- **Revised 2026-12-10 by D-37:** NOTIFY payloads and all caches are tenant-keyed; SSE is filtered by tenant.
