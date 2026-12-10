# D-17 Event envelope and naming

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-17](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Envelope** (`@dms/contracts/events`): `{eventId: uuidv7, type, version: int, occurredAt, actor: {type, id, onBehalfOf?}, aggregate: {type, id}, documentId?, traceContext, payload}`. Payloads are thin (ids, changed fields, `rowVersion`), and consumers re-read state.
- **Names** follow `<aggregate>.<event_snake_case>`, in two segments. Renames:
  - CORE `document.version.created` → `document.version_created`.
  - PIPE `ingest.job.completed` → `ingest.completed`; `ingest.job.failed` → `ingest.failed`.
  - PIPE `page.text.available` and CORE `ocr.completed` → `document.text_extracted`.
  - PIPE `annotation.redaction.applied` → `redaction.requested` (core) and `redaction.applied` (core, after the rendition exists).
  - CORE `rendition.ready` → `rendition.created`.
  - CORE `document.indexed` → `document.filed`.
  - PIPE `legal_hold.changed` → `legal_hold.applied` / `legal_hold.released`.
  - CONC `ingest.stage_completed` / `ingest.stage_failed` are **not outbox events**; they are internal queue chaining (D-07).
- The full catalogue is in §3.4.
- **Read with:** CORE §3.3, §2 2.4; PIPE §6 events rows; CONC §5 table.

- **Revised 2026-12-10 by D-34:** the envelope carries `tenantId`; tenant lifecycle events are added to §3.4.

- **Implementation (Phase 0):** `packages/contracts/src/events` (EventEnvelope with tenantId, event registry).
