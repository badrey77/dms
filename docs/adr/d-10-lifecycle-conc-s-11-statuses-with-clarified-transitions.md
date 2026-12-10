# D-10 Lifecycle: CONC's 11 statuses, with clarified transitions

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-10](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Statuses:** `captured, processing, review, filed, in_workflow, active, retained, disposition_pending, disposed, failed, trashed`. CORE's `deleted` becomes `trashed`; CORE's `record` becomes `retained`.
- **Amendments to CONC §3:**
  1. `captured` is set by `register`. The first later stage moves it to `processing`.
  2. On `document.filed`, if no workflow auto-start rule matches (always true before B4), Lifecycle transitions `filed → active` in the same transaction.
  3. New versions (`new_version` profile) never change status.
  4. `retained` means a declared record, with content frozen. The retention clock (`retention_start_at`, `disposition_due_at`) can also run on `active` documents. Add the transition **`active → disposition_pending`** (sweep, guard: no legal hold).
  5. `is_record` stays as a flag for approval rules after disposal.
- **Read with:** CONC §3 table; CORE §2 1.9, 5.3.
