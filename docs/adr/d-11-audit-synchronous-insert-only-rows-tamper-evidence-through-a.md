# D-11 Audit: synchronous insert-only rows, tamper evidence through an async sealer

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-11](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Write `audit_event` in the request transaction (or right after a denial), with insert-only grants and a trigger, partitioned monthly, as CONC §2.7 and CORE §3.2 agree.
  - **Remove `prev_hash`/`hash` from `audit_event`.** A singleton `audit.seal` job runs every 5 s and appends to the insert-only `audit_seal(seq bigint pk, audit_id, occurred_at, prev_hash, hash)` in seal order. Chain order is seal order, so late-committing rows are never skipped.
  - A nightly anchor writes the head hash to the `dms-audit-archive` bucket.
  - Read granularity:
    - Every content download is audited.
    - Page, image and text views are audited as one `document.view` event per user, document and version per 30 min (in-process LRU dedupe, per instance).
    - Each list or search request is one event carrying the result ids.

- **Revised 2026-12-10 by D-37:** one hash chain and anchor per tenant; platform audit is separate; retention forever (Q-04).
