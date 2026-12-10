# D-12 API contract: code-first Zod, then committed OpenAPI, then Orval

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-12](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Zod DTOs live in `@dms/contracts` and are used by controllers through `nestjs-zod`.
  - At build time the API emits OpenAPI 3.1 into `packages/contracts/openapi.json`, which is committed.
  - CI runs `oasdiff` breaking-change detection; a breaking change needs a label.
  - Orval generates `@dms/api-client` from it: fetchers, TanStack hooks, Zod and MSW. Client drift fails CI.
  - **Phase-0 contract stubs.** The Zod DTOs and 501 controller stubs for every Phase 1 endpoint land in Phase 0, so the UI builds on mocks.

- **Implementation (Phase 0):** nestjs-zod DTOs; `pnpm openapi:gen` writes `packages/contracts/openapi.json` (OpenAPI 3.1); CI fails on drift and on oasdiff breaking changes without the `breaking-change` label.
