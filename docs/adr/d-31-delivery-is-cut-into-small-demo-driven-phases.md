# D-31 Delivery is cut into small, demo-driven phases

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-31](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Delivery runs as Phases 0–15 plus rolling Phase 16+ slices (Phase overview, §4). Each phase is about 2–3 weeks and ends with a scripted demo the user runs (`pnpm demo:phaseN`), automated as `pnpm demo:verify N`.
  - The sub-plans' "Phase 1…6" are README build stages, written **B1…B6** here. Their task lists are re-sequenced into the delivery phases.
  - Consequences:
    - Phase 0 includes a folder read slice and the containerized `app` profile.
    - Phase 1 enforces authorization with a permissive seeded ACL (everyone: Owner on Root); real ACLs, groups and roles come in Phase 2.
    - The outbox relay waits for its first consumer (search, Phase 5). Outbox rows are written from Phase 1.
    - The audit sealer arrives in Phase 2.
    - Text layer and pdf.js arrive in Phase 3.
    - Redaction burn-in is Phase 11.

- **Revised 2026-12-10 (multi-tenancy):** Phase 0 now includes tenancy, RLS, per-tenant realms and a two-tenant demo. A new **Phase 7 (Tenant onboarding & platform console)** was inserted, so the former Phases 7–15 and 15+ are now 8–16 and 16+. Phase 2 gains the cross-tenant isolation suite.
