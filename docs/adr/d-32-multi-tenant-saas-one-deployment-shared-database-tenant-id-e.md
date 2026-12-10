# D-32 Multi-tenant SaaS: one deployment, shared database, `tenant_id` everywhere (reverses D-23; answered Q-01)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-32](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - One deployment (one per region "cell", Q-32) serves many tenants. They share the PostgreSQL database and schema, the buckets (under per-tenant prefixes), and the worker and sidecar pools.
  - **Platform tables** have no `tenant_id` and no RLS, and are reachable only through `core/tenancy` and the `dms_platform` role:
    - `tenant (id, slug citext unique, name, status, plan, oidc_issuer, oidc_client_id, oidc_client_secret_ref, org_claim null, kms_key_ref, settings jsonb, created_at)`. Status is one of provisioning, active, suspended, deleting, deleted.
    - `tenant_domain (domain citext pk, tenant_id, kind subdomain|custom, verified_at)`.
    - `tenant_idp (id, tenant_id, kind oidc|saml|local, alias, display_name, config jsonb, secret_ref, enabled, sync_status)`. It mirrors what is configured in the tenant's Keycloak realm.
    - `tenant_quota`, `tenant_usage_daily`, `volume`, `platform_user`, `platform_audit_event`, `support_grant`.
  - **Tenant-owned tables (all others).**
    - `tenant_id uuid not null` is the first column of every composite unique key, for example `(tenant_id, key)` for templates and roles, `(tenant_id, name)` for tags, and `(tenant_id, oidc_subject)` for users.
    - Each table has `unique (tenant_id, id)` and **composite foreign keys** `(tenant_id, x_id) → x(tenant_id, id)`, so a row can never reference another tenant's row.
    - Hot indexes lead with `tenant_id`.
  - Users exist per tenant. The same person in two tenants is two users, with no tenant switcher in v1 (Q-38).
  - The ACL principal `everyone` means all users of the tenant.
  - Reserved slugs: `www, api, app, auth, platform, admin, console, static, mail, status`.

- **Revises:**

- **Implementation (Phase 0):** tenancy tables in `0002_tenancy.sql`; `tenant_id` + composite FKs on every tenant table.
