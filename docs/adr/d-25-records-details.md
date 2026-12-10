# D-25 Records details

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-25](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Retention schedule resolution order: document > nearest folder > template, so `template.default_retention_schedule_id` is added.
  - Legal holds follow CONC: `legal_hold.scope jsonb` plus a materialized `legal_hold_item`. The `holds.reconcile` job and consumers on `document.captured` and `document.moved` cover folder and query scopes.
  - The disposition executor locks the document row `FOR UPDATE` and re-checks holds and workflow state.
  - What is kept after disposal: a stub plus a certificate (Q-21).
