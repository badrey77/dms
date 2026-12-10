# D-21 Metadata model details

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-21](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Use CONC typed EAV `field_value`.
  - Field types: CONC's list (`text, number, money, date, datetime, boolean, enum, lookup, user`).
  - **Template changes are additive** (add a field, retire a field); a breaking change needs a new template key. CORE's "immutable template versions" is dropped.
  - Metadata is **not versioned** with content. History comes from audit diffs (`GET /documents/{id}/metadata/history`, B2). UI's per-version metadata snapshot (S6) becomes this history view.
  - Link types: CONC's list plus `reply_to`.
