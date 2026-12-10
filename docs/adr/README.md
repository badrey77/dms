# Architecture decision records

One short record per decision D-xx of [MASTER_PLAN.md](../planning/MASTER_PLAN.md), which stays the source of the full rationale. A new decision gets the next number in both places.

| ADR | Decision | Status |
|---|---|---|
| [D-01](d-01-query-layer-kysely-plain-sql-forward-only-migrations.md) | Query layer: Kysely + plain-SQL forward-only migrations (not Drizzle) | Accepted |
| [D-02](d-02-acl-model-for-v1-allow-only-shared-acl-objects-13-bit-mask-d.md) | ACL model for v1: allow-only, shared ACL objects, 13-bit mask; deny reserved | Accepted |
| [D-03](d-03-single-content-entry-path-every-new-original-goes-through-in.md) | Single content entry path: every new original goes through `ingest_job` | Accepted |
| [D-04](d-04-canonical-pipeline-stages-and-job-profiles.md) | Canonical pipeline stages and job profiles | Accepted |
| [D-05](d-05-one-canonical-monorepo-layout.md) | One canonical monorepo layout | Accepted |
| [D-06](d-06-table-ownership-and-contexts.md) | Table ownership and contexts | Accepted |
| [D-07](d-07-queue-pg-boss-everywhere.md) | Queue: pg-boss everywhere (confirmed) | Accepted |
| [D-08](d-08-auth-oidc-through-a-nestjs-bff-for-the-web-bearer-for-everyt.md) | Auth: OIDC through a NestJS BFF for the web, bearer for everything else | Accepted |
| [D-09](d-09-api-naming-reconciliation.md) | API naming reconciliation | Accepted |
| [D-10](d-10-lifecycle-conc-s-11-statuses-with-clarified-transitions.md) | Lifecycle: CONC's 11 statuses, with clarified transitions | Accepted |
| [D-11](d-11-audit-synchronous-insert-only-rows-tamper-evidence-through-a.md) | Audit: synchronous insert-only rows, tamper evidence through an async sealer | Accepted |
| [D-12](d-12-api-contract-code-first-zod-then-committed-openapi-then-orva.md) | API contract: code-first Zod, then committed OpenAPI, then Orval | Accepted |
| [D-13](d-13-upload-and-promotion.md) | Upload and promotion | Accepted |
| [D-14](d-14-blob-identity-dedup-scope-volumes.md) | Blob identity, dedup scope, volumes | Accepted |
| [D-15](d-15-rendition-model.md) | Rendition model | Accepted |
| [D-16](d-16-rights-on-the-wire-system-permissions-review-access.md) | Rights on the wire, system permissions, review access | Accepted |
| [D-17](d-17-event-envelope-and-naming.md) | Event envelope and naming | Accepted |
| [D-18](d-18-redaction-marks-in-b2-burn-in-in-b3.md) | Redaction: marks in B2 (Phase 6), burn-in in B3 (Phase 11) | Accepted |
| [D-19](d-19-annotation-anchoring.md) | Annotation anchoring | Accepted |
| [D-20](d-20-review-queue-stays-separate-from-workflow-tasks.md) | Review queue stays separate from workflow tasks | Accepted |
| [D-21](d-21-metadata-model-details.md) | Metadata model details | Accepted |
| [D-22](d-22-locking-concurrency-folders.md) | Locking, concurrency, folders | Accepted |
| [D-23](d-23-tenancy-reversed-2026-12-10-by-d-32.md) | Tenancy — REVERSED 2026-12-10 by D-32 (Q-01 answered: multi-tenant SaaS) | Superseded by D-32 |
| [D-24](d-24-workflow-engine-in-house-json-state-machine-on-postgres.md) | Workflow engine: in-house JSON state machine on Postgres (default, pending Q-19) | Accepted |
| [D-25](d-25-records-details.md) | Records details | Accepted |
| [D-26](d-26-imaging-sidecar-and-helper-containers-accepted.md) | Imaging sidecar (Python) and helper containers: accepted | Accepted |
| [D-27](d-27-phase-scope-adjustments.md) | Phase scope adjustments | Accepted |
| [D-28](d-28-caching-and-realtime.md) | Caching and realtime | Accepted |
| [D-29](d-29-not-in-v1.md) | Not in v1 | Accepted |
| [D-30](d-30-tooling.md) | Tooling | Accepted |
| [D-31](d-31-delivery-is-cut-into-small-demo-driven-phases.md) | Delivery is cut into small, demo-driven phases | Accepted |
| [D-32](d-32-multi-tenant-saas-one-deployment-shared-database-tenant-id-e.md) | Multi-tenant SaaS: one deployment, shared database, `tenant_id` everywhere (reverses D-23; answered Q-01) | Accepted |
| [D-33](d-33-row-level-security-enforces-tenant-isolation.md) | Row-level security (RLS) enforces tenant isolation (revises D-29) | Accepted |
| [D-34](d-34-tenant-context-in-async-work.md) | Tenant context in async work (revises D-07, D-17) | Accepted |
| [D-35](d-35-tenant-resolution-and-identity-subdomain-keycloak-realm-per.md) | Tenant resolution and identity: subdomain, Keycloak realm per tenant (revises D-08, D-16; answers Q-02) | Accepted |
| [D-36](d-36-storage-dedup-and-encryption-per-tenant.md) | Storage, dedup and encryption per tenant (revises D-13, D-14, D-29) | Accepted |
| [D-37](d-37-search-audit-realtime-and-caches-per-tenant.md) | Search, audit, realtime and caches per tenant (revises D-11, D-28) | Accepted |
| [D-38](d-38-quotas-limits-metering-and-billing-hooks.md) | Quotas, limits, metering and billing hooks | Accepted |
| [D-39](d-39-tenant-lifecycle-provisioning-platform-console.md) | Tenant lifecycle, provisioning, platform console | Accepted |
