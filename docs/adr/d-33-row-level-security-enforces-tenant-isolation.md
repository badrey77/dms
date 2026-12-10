# D-33 Row-level security (RLS) enforces tenant isolation (revises D-29)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-33](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Policy.**
  - Every tenant-owned table has `ENABLE` and `FORCE ROW LEVEL SECURITY`, with one policy: `tenant_isolation USING (tenant_id = current_setting('app.tenant_id', true)::uuid) WITH CHECK (same)`.
  - If the variable is unset, no rows are visible and every write fails. The system fails closed.
- **DB roles.**
  - `dms_api` and `dms_worker` are `NOBYPASSRLS` and are not table owners.
  - `dms_owner` owns the schema and only runs migrations.
  - `dms_platform` (`BYPASSRLS`) is used only by `core/tenancy`, for provisioning, metering, purge and quotas, with narrow grants.
  - `dms_relay` (`BYPASSRLS`) may only `SELECT/UPDATE outbox_event`, `SELECT audit_event` and `INSERT audit_seal`.
  - No application path uses a superuser.
- **Kysely integration.**
  - `Db.tx()` requires a `TenantContext` from CLS. Its first statement is `select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`. These settings are transaction-local, so they are safe with pooling and PgBouncer transaction mode.
  - Read-only requests run in a read-only transaction.

- **Revises:** D-29 (RLS is now in v1), D-01 (`Db.tx` semantics), CORE §3.1 "RLS later".

- **Implementation (Phase 0):** `0001_rls_framework.sql` (`app_current_tenant()`, `create_tenant_table_policy`); `Db.tx(ctx, fn)` sets `app.tenant_id` transaction-locally; coverage + isolation tests in `packages/db/src/*.int.test.ts`; dependency-cruiser restricts `@dms/db/platform` to tenancy code.
