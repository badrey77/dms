# D-20 Review queue stays separate from workflow tasks

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-20](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `review_item` is a PIPE-owned table in B3: `reasons text[]`, `status ∈ {open, claimed, resolved, rejected}`, `claimed_by`, `lease_until` (15 min), `proposed jsonb`, `decision jsonb`.
  - It is **not** migrated to workflow tasks in B4. The UI may add a combined "My work" view later.
  - API: `GET /review-items`, `GET /review-items/{id}`, `POST …/claim`, `POST …/release`, `PUT /review-items/{id}` (draft), `POST …/submit`, `POST …/reject`.
