# D-34 Tenant context in async work (revises D-07, D-17)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-34](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Jobs.**
  - `@dms/queue` `send()` requires a `tenantId` in the job envelope.
  - Queues declared `platform: true` (metering, provisioning, the scheduler fan-out) are the only exceptions.
  - The worker wrapper opens `Db.tx` in the job's tenant before calling the handler. pg-boss tables live in schema `pgboss`, at platform level.
- **Outbox.**
  - `outbox_event` has `tenant_id`, under RLS for writers.
  - The relay (`dms_relay`) reads across tenants and copies `tenantId` into the event envelope and the job.
  - Consumers run inside that tenant. `processed_event` and `consumer_offset` are keyed by tenant.
- **Scheduled work** (retention sweep, lock expiry, holds reconcile, GC, audit seal, partition maintenance) runs as a platform cron that fans out one job per active tenant, with `singletonKey` per tenant. One tenant's volume or failure never blocks another.
- **Fairness.**
  - Heavy queues (`ingest.normalize`, `ingest.ocr`, `rendition.render`) get per-tenant in-flight caps and weighted round-robin in the worker, with caps from quotas (D-38).
  - Jobs of suspended tenants are deferred.
