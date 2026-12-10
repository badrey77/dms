# Phase 1 interfaces (CORE stream)

Status: DRAFT, kept current while Phase 1 is built (branch of the CORE stream). PIPE and UI: read this
before integrating. `packages/contracts/openapi.json` stays the contract for HTTP shapes.

## 0. Coordination rules

- **Migration numbers.** CORE uses `0005`–`0009`. **PIPE starts at `0010`.** (The runner refuses duplicate
  numbers; renumber at integration if needed, nothing is applied anywhere yet.)
- `document_version.original_blob_sha256` is **`text`, 64 lowercase hex chars** (the port passes hex). CORE
  cannot reference `file_blob` (PIPE's table, created later). **PIPE adds the FK in its migration**:
  `ALTER TABLE document_version ADD CONSTRAINT document_version_blob_fk FOREIGN KEY (tenant_id, original_blob_sha256) REFERENCES file_blob (tenant_id, sha256);`
  (so `file_blob.sha256` should be `text` hex too, or convert).
- Event payload schemas live in `packages/contracts/src/events/`. CORE's are in `repository.ts`; PIPE adds
  its own file (e.g. `content.ts`) and one spread in `registry.ts` `EVENTS`.
- Every mutating route needs `@Audited(...)` (reflection test fails otherwise), see §3.

(Sections below are completed as the steps land.)
