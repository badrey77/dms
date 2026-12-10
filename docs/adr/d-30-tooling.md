# D-30 Tooling

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-30](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - pnpm workspaces, Turborepo, TS project references, ESLint + Prettier.
  - Vitest with `unplugin-swc` and Testcontainers; Playwright and axe for the web; pytest for the sidecar.
  - GitHub Actions.
  - Dependency rules are enforced by `dependency-cruiser`: `apps/web` must not import `core`, `db` or `storage`; controllers must not import DAOs; `@dms/domain` has no I/O imports.
- All plans already agree here; the decision only records it.

- **Implementation (Phase 0):** NestJS 11 (nestjs-zod 5 requires <= 11); Vitest + SWC for Nest DI tests; Nest scripts run from compiled `dist` (tsx/esbuild emits no decorator metadata).
