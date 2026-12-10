# D-05 One canonical monorepo layout

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-05](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- See §3.1. In short:
  - CONC's `packages/core` (a Nest library with one folder per context) plus thin `apps/api` and `apps/worker`.
  - CORE's `authz-core`, `search-core` and `workflow-core` become **subpath exports of `@dms/domain`**.
  - CONC's `sdk` becomes UI's Orval-generated **`@dms/api-client`**.
  - Compose, Keycloak and PG init live in `infra/`; shared lint/ts presets live in `tooling/`.
  - The sidecar is `services/imaging`.
  - Event payload schemas live in `@dms/contracts/events`; outbox mechanics live in `@dms/events`.
  - PIPE's `packages/pipeline` becomes `packages/core/src/pipeline`; PIPE's `packages/connectors` is kept.
- **Rationale.** One shared Nest library keeps the api and worker processes identical in behavior. Pure logic stays I/O-free and testable without sprawling across packages.
- **Read with:** CONC §1.2, CORE §1, PIPE §1.1 (shared packages), UI §1.2.
- **Revised 2026-12-10 by D-35/D-39:** adds `apps/console` (platform console) and `packages/core/src/tenancy`.

- **Revised 2026-12-10 by D-35/D-39:** adds `apps/console` (platform console) and `packages/core/src/tenancy`.
