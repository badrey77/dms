# D-07 Queue: pg-boss everywhere (confirmed)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-07](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - pg-boss (v10+, schema `pgboss`) sits behind the `@dms/queue` `JobQueue` port. There is no Redis.
  - **Two mechanisms, clear roles:**
    1. Domain events: transactional `outbox_event`, then the relay, then one pg-boss queue per consumer.
    2. Pipeline stage chaining: the orchestrator `advance()` enqueues the next stage **directly in the same transaction** (no outbox hop).
  - Broadcasts to every API instance (ACL cache invalidation, SSE fan-out) use Postgres `LISTEN/NOTIFY`, not queues.

- **Revised 2026-12-10 by D-34:** every job carries `tenantId`; the outbox relay runs as the cross-tenant `dms_relay` role; scheduled jobs fan out per tenant.

- **Implementation (Phase 0):** schema `pgboss` created in `infra/postgres/init/03-pgboss.sql`; dms_api and dms_worker get USAGE+CREATE and DML on each other's pg-boss objects via default privileges.
