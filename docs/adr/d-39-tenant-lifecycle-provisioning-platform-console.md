# D-39 Tenant lifecycle, provisioning, platform console

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-39](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **States:** `provisioning → active ⇄ suspended → deleting → deleted`.
- **Provisioning** is an idempotent platform job; from Phase 0 it is also the CLI `pnpm tenant:create <slug>`. It runs these steps:
  1. Create the `tenant` and `tenant_domain` rows.
  2. Create the Keycloak realm from the template and store the client secret reference.
  3. Create the KMS key.
  4. Seed default data *in the tenant's context*: root folder, root ACL, system roles, default quotas.
  5. Invite the first tenant admin by email.
  6. Emit `tenant.provisioned`.
- **Suspension** revokes sessions, returns 403 `TENANT_SUSPENDED` and defers jobs. Data is untouched.
- **Deletion.**
  1. Started on request (tenant admin or operator). A 30-day read-only grace period follows, with a downloadable export package: content, metadata as JSON/CSV, the audit chain.
  2. Deletion is **blocked while any legal hold is active**.

- **Implementation (Phase 0):** `pnpm tenant:create` (`apps/api/src/cli/tenant-create.ts` -> `ProvisioningService`, idempotent).
