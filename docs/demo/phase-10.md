# Phase 10 demo: bulk import and capture sources

Import 200 documents from a manifest, drop a scanned batch into a watched folder (separator sheets split it) and receive a mail with two
attachments, each becoming a document.

Automated version: `pnpm demo:verify 10` runs the cross-tenant probe, `pnpm test:isolation` and `tools/demo/phase10-probe.mjs` (every API step
below). The browser script is the UI stream's `apps/web/e2e/demo/phase10.demo.ts`. The probe was **not run** by the backend stream (the demo
stack belongs to the user); the same behaviour is covered by `apps/api/src/pipe.int.test.ts` (Phase 10 block).

API reference: [`docs/planning/phase10-interfaces.md`](../planning/phase10-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase10           # full reset and seed
pnpm demo:phase10 --only    # only the Phase 10 setup, on a stack already seeded with Phase 9
```

`demo:phase10` runs `demo:phase9`, then creates **Finance / Bulk import** and **Finance / Inbox** and two capture sources of acme: **Scanner 1**
(watched folder `tools/demo/inbox/scanner1`, mounted at `/inbox/scanner1` in the worker, polled every 10 s) and **Demo mailbox** (GreenMail,
IMAP `greenmail:3143`, user `demo`). The stack now includes GreenMail and the worker mount. Re-apply the MinIO policy (`infra/minio/dms-app-policy.json`)
on an existing stack for the S3 inbox listing.

Fixtures (`tools/demo/fixtures/`, regenerate with `pnpm demo:fixtures:phase10`): `bulk/manifest.csv` (200 rows, row 57 has template `Invoce`),
`bulk/bulk.zip` (200 one-page PDFs), `inbox/batch-with-separators.pdf` (7 pages: contract A, separator, delivery note B, separator, report C).

## Steps

1. **Dry run.** Sign in as `admin` / `demo`. `POST /api/v1/ingest/batches` with `manifest.csv` and `bulk.zip` and `dryRun=true` answers
   `ok: false` with one error: `row 57: unknown template 'Invoce'`. Nothing is created.
2. **Real run.** Fix the typo (`Invoce` to `invoice`) and submit with an `Idempotency-Key`: `202`, a batch of 200 rows. Watch
   `GET /api/v1/ingest/batches/{id}` (counts move from queued to completed) or the `batch.updated` events on the stream. 200 documents appear in
   **Finance / Bulk import**, each with template Invoice, its invoice number and vendor from the manifest. `GET .../rows?state=failed` is empty.
3. **Watched folder.** Copy `tools/demo/fixtures/inbox/batch-with-separators.pdf` into `tools/demo/inbox/scanner1/`. Within about 20 seconds the file
   moves to `scanner1/processed/` and **Finance / Inbox** holds three documents (`...-1.pdf`, `-2.pdf`, `-3.pdf`: 2, 1 and 2 pages; the separator
   sheets are gone). **Scanner 1** shows last poll ok and one ingested.
4. **Mailbox.** `pnpm demo:send-mail`. Within about 20 seconds **Finance / Inbox** holds the message (`.eml`, its body rendered as PDF) and its two
   attachments, each linked to the message (`attachment_of`). Sending the same message again (same Message-ID) creates nothing.
5. **Platform.** As `operator` / `demo`: `GET /platform/v1/volumes/stats` shows bytes and objects per volume and per workspace;
   `GET /platform/v1/maintenance` the last GC and scrub run per workspace. As admin, `POST /api/v1/admin/maintenance/gc/run` queues a GC run.

Then `pnpm demo:down` when finished.
