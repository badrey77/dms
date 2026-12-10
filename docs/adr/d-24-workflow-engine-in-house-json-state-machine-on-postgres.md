# D-24 Workflow engine: in-house JSON state machine on Postgres (default, pending Q-19)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-24](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - CORE §3.7 design: a pure transition function in `@dms/domain/workflow`, effects as data, pg-boss timers, behind a `WorkflowRuntime` port.
  - There is no visual designer in v1; the admin view is read-only and enable/disable.
  - Disposition approval uses the `disposition-batches` endpoints directly, not a seeded workflow. This decouples B5 from the engine.
  - Workflow grants (CORE §3.1 `acl_grant`) are adopted for B4. They are checked on direct access only and are not added to search filtering.
