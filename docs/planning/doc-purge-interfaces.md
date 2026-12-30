# Permanent deletion of trashed documents: contract

Migration `0037_document_purge.sql`. Schemas: `packages/contracts/src/purge.ts`. Service: `packages/core/src/records/purge.service.ts`.

## Permission
`documents.purge`, held by the `admin` system role. It works tenant wide: no ACL entry on the document is needed. Without it: `403 PERMISSION_REQUIRED`.

## Endpoints

| Call | Answer |
|---|---|
| `POST /api/v1/documents/{id}/purge` `{confirmName}` | `204` |
| `POST /api/v1/trash/purge` `{olderThanDays?: 0, confirm: "EMPTY TRASH"}` | `202 {id, status}`: an operation of type `purge`, read with `GET /operations/{id}` |

Errors of the single call: `404 NOT_FOUND` (unknown, other tenant, already purged), `409 INVALID_TRANSITION` (not in the trash),
`409 LEGAL_HOLD_ACTIVE` (with `holds`), `409 RECORD_FROZEN`, `422 CONFIRMATION_MISMATCH` (`confirmName` is compared exactly).
"Empty trash" covers the whole trash of the tenant; refused documents are failed items with the same codes and stay.
`POST /operations` does not accept the type `purge`.

## What is erased
Versions, pages and their text, renditions (searchable PDF, page images, thumbnails, previews, OCR words, redacted copies),
annotations and redaction runs, metadata values, tags, links, search entries, check-out lock, recent-document entries,
temporary workflow rights, notifications, workflow comments, extracted values (review items, ingest job results and stage
outputs, bulk import rows) and the file names and blob references of the capture rows. Running ingest jobs are cancelled.
The files themselves are removed by the blob garbage collector after `BLOB_GC_GRACE_HOURS` (default 24). A file shared with
another document (deduplication) stays.

## What remains
- A hidden tombstone row in `document` (`deleted_at`, `purged_at`, `purged_by`, name `purged`): workflow, legal hold,
  disposition and break-glass history have foreign keys on it. There is no new document status and no certificate.
- History without content: the audit trail (including the document's name), workflow steps, released holds, disposition
  batch items (which keep the name they were proposed with), break-glass reasons.
- Backups made before the deletion.

Audit: `document.purged` `{name, folderId, versionCount, bytes}`; from the command line the actor type is `system` and
`details.actor` is `system:devms-cli`.

## Command line (inside the api container)

```
node dist/cli/devms-purge.js --tenant <slug> --document <id> [--confirm-name <name>] [--gc-now]
node dist/cli/devms-purge.js --tenant <slug> --empty-trash [--older-than-days <n>] [--gc-now]
node dist/cli/devms-purge.js --tenant <slug> --gc-now
```

`--gc-now` collects the tenant's unreferenced blobs older than 15 minutes (all of them, not only those of this purge); the 15 minutes protect files being uploaded at that moment (blob stored, not yet referenced).

Note: migration 0037 also fixes disposition (0036), whose capture rows kept referencing the original file so that the
garbage collector never freed it. Documents disposed before 0037 are not cleaned retroactively.
