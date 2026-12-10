# D-37 Search, audit, realtime and caches per tenant (revises D-11, D-28)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-37](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Search.**
  - `search_document` and `search_page` carry `tenant_id` under RLS.
  - The future OpenSearch adapter uses a shared index with a mandatory `tenant_id` filter and routing by tenant, or an index per large tenant.
  - The default FTS language is a tenant setting.
- **Audit.**
  - `audit_event.tenant_id` is under RLS. There is **one hash chain per tenant** (`audit_seal` PK `(tenant_id, seq)`), anchored nightly to `tenants/<id>/audit-anchors/`. Tenants export and verify their own chain.
  - Operator actions go to `platform_audit_event` (its own chain). Actions that touch a tenant are mirrored into that tenant's audit.
  - Retention: forever, with partitions archived after 24 months (Q-04 answered).
- **Realtime and caches.** NOTIFY payloads carry `tenant_id`. SSE streams are filtered by tenant and user. All caches (principal set, readable ACL ids, tenant config) are keyed `tenant:<id>:…`.
